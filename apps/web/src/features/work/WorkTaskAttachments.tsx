'use client'

/**
 * Attachments a handed-over Task carries for its current human (hook
 * `demo-journey-support-human-attachments-WORK-UI-HOOK`): `GET /api/assets?entity_type=task&
 * entity_id=…`, every page. Each item is an exact version the capture's owner chose to share,
 * read-only. `attachment_access.unavailable_count` is said in words even when no item is left —
 * access ends with Undo, trash or reassignment, and a silently empty list would hide that.
 *
 * A failed read is shown as a failed read.
 *
 * "Anhang hinzufügen" (the section header's add button, the drawer's own header-action pattern)
 * uploads a file as an ordinary DAM asset linked to this Task (`asset_entity_links`, type
 * `task`) through `POST /api/assets/upload` — the DAM's upload, with the same link fields the DAM
 * sends. Nothing is written to the Task itself. The section is therefore always there: it
 * carries the one way to attach a file. "Entfernen" takes the link away again (the file stays in
 * the DAM) through the asset's own update, with Undo.
 *
 * A recording among the attachments can be listened to where it is: an audio row carries
 * "Abspielen" / "Pause" next to "Herunterladen" (`useAudioPlayback`), which asks for the asset's
 * own signed download URL on the first click only and keeps one recording playing per page.
 *
 * A recording among the attachments carries "Präsentation erstellen" for the person who owns the
 * file (the job reads a recording only for its owner). The job is started at the job endpoint
 * with this Task as its origin — never through a Task update — and its finished presentation is
 * attached to the Task as a result, which the drawer's "Result" section draws.
 */

import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useFormatter, useLocale, useTranslations } from 'next-intl'

import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ToastAction,
  useToast,
} from '@/design-system'
import { taskKeys } from '@/features/tasks/model/query-keys'
import {
  AssetApiError,
  assetsAPI,
  checkAssetDuplicates,
  type AssetDuplicateMatch,
  type AssetListItem,
} from '@/lib/api/assets'
import { useAudioPlayback } from '@/lib/audio-playback'
import { formatFileSize } from '@/lib/file-size'
import { AuthContext } from '@/lib/supabase/auth-context'

import { WorkAudioPresentationStatus, WorkAudioPresentationTemplate } from './WorkAudioPresentation'
import {
  audioPresentationIsRunning,
  useAudioPresentation,
  useAudioPresentationTemplateChoices,
} from './work-audio-presentation'
import styles from './WorkTaskAttachments.module.css'

/** What the transcription reads: audio, and the WebM container browsers record into. */
function isRecording(mime: string): boolean {
  return mime.startsWith('audio/') || mime.startsWith('video/webm')
}

/**
 * What can be listened to here: an audio file. Deliberately narrower than `isRecording` — a WebM
 * video is transcribed, but this row's control only plays sound.
 */
function isAudio(mime: string): boolean {
  return mime.startsWith('audio/')
}

/**
 * "Abspielen" / "Pause" for one recording of a Task, so an attached recording can be listened to
 * and not only downloaded. Only an audio row carries it; any other row gets no parts at all.
 * `useAudioPlayback` signs the URL on the first click only and keeps one recording playing per
 * page. A row whose URL cannot be fetched says so in one sentence instead of looking as if it had
 * played.
 */
function TaskAttachmentPlayback({
  item,
  children,
}: {
  item: AssetListItem
  /** The row places the two parts: the button next to "Herunterladen", the failure under the row. */
  children(parts: { action: ReactNode; status: ReactNode }): ReactNode
}) {
  const t = useTranslations('work.taskAttachments')
  const playable = isAudio(item.mime)
  const playback = useAudioPlayback(item.id, playable ? item.id : null)

  if (!playable) return children({ action: null, status: null })

  const name = item.original_filename
  const playing = playback.phase === 'playing'

  return children({
    action: (
      <Button
        type="button"
        variant="secondary"
        size="xs"
        // While the URL is being signed the row still reads "Abspielen" and takes no second click.
        disabled={playback.phase === 'loading'}
        aria-label={playing ? t('pauseNamed', { name }) : t('playNamed', { name })}
        data-work-el="task-attachment-play"
        onClick={() => void playback.toggle()}
      >
        {playing ? t('pause') : t('play')}
      </Button>
    ),
    status: playback.failed ? (
      <div className={styles.rowState}>
        <p className={styles.stateLine} role="alert" data-work-el="task-attachment-play-failed">
          {t('playFailed')}
        </p>
      </div>
    ) : null,
  })
}

/**
 * "Präsentation erstellen" and its status line for one recording of a Task. With more than one
 * template the button opens the choice first; with one it starts at once.
 */
function TaskAttachmentPresentation({
  item,
  taskId,
  children,
}: {
  item: AssetListItem
  taskId: string
  /** The row places the two parts: the button next to "Download", the status under the row. */
  children(parts: { action: ReactNode; status: ReactNode }): ReactNode
}) {
  const t = useTranslations('work.presentation')
  const queryClient = useQueryClient()
  const presentation = useAudioPresentation(item.id, { kind: 'task', taskId })
  const choices = useAudioPresentationTemplateChoices(true)
  const [open, setOpen] = useState(false)
  const [template, setTemplate] = useState<string | null>(null)
  const running = audioPresentationIsRunning(presentation.job)
  const status = presentation.job?.status ?? null
  const seenStatus = useRef(status)

  // The finished presentation is a new result of this Task: read the "Result" section again.
  useEffect(() => {
    const before = seenStatus.current
    seenStatus.current = status
    if (before !== status && (status === 'done' || status === 'partial')) {
      void queryClient.invalidateQueries({ queryKey: taskKeys.results(taskId) })
    }
  }, [queryClient, status, taskId])

  const blocked = running || presentation.pending !== null
  const withChoice = Boolean(choices && choices.templates.length > 1)
  const start = () => {
    setOpen(false)
    void presentation.start(template)
  }
  const trigger = (
    <Button
      type="button"
      variant="secondary"
      size="xs"
      loading={presentation.pending === 'start'}
      disabled={blocked}
      title={running ? t('running') : undefined}
      data-work-el="presentation-create"
      onClick={withChoice ? undefined : start}
    >
      {t('create')}
    </Button>
  )

  return children({
    action:
      withChoice && !blocked ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
          <PopoverContent align="end" sideOffset={6} className={styles.choice}>
            <span className={styles.choiceLabel}>{t('templateLabel')}</span>
            <WorkAudioPresentationTemplate
              choices={choices}
              value={template}
              onChange={setTemplate}
              className={styles.choiceField}
            />
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-work-el="presentation-start"
              onClick={start}
            >
              {t('start')}
            </Button>
          </PopoverContent>
        </Popover>
      ) : (
        trigger
      ),
    status: (
      <div className={styles.rowState}>
        <WorkAudioPresentationStatus
          presentation={presentation}
          lineClassName={styles.stateLine}
        />
      </div>
    ),
  })
}

interface Loaded {
  items: AssetListItem[]
  unavailable: number
}

/** One upload at a time; the bytes are the browser's real sent bytes. */
interface UploadState {
  name: string
  loadedBytes: number | null
  totalBytes: number
  /** Files still waiting behind this one. */
  waiting: number
  checkingDuplicates?: boolean
}

interface DuplicateDecision {
  file: File
  matches: AssetDuplicateMatch[]
  remaining: File[]
  uploadedAssetId?: string
  postUpload?: boolean
}

export function WorkTaskAttachments({ taskId }: { taskId: string }) {
  const t = useTranslations('work.taskAttachments')
  const work = useTranslations('work')
  const formatter = useFormatter()
  const locale = useLocale()
  const { toast } = useToast()
  const fileInput = useRef<HTMLInputElement | null>(null)
  const uploadAbort = useRef<AbortController | null>(null)
  const duplicateDeleteTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const [upload, setUpload] = useState<UploadState | null>(null)
  const [duplicateDecision, setDuplicateDecision] = useState<DuplicateDecision | null>(null)
  const [duplicateCheckUnavailable, setDuplicateCheckUnavailable] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null)
  const [unlinkFailed, setUnlinkFailed] = useState(false)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [downloadFailed, setDownloadFailed] = useState<string | null>(null)
  const viewerId = useContext(AuthContext)?.user?.id ?? null

  useEffect(() => {
    let active = true
    setFailed(false)
    void (async () => {
      try {
        const items: AssetListItem[] = []
        let unavailable = 0
        const seen = new Set<string>()
        let cursor: string | undefined
        do {
          const page = await assetsAPI.listAssets({
            entity_type: 'task',
            entity_id: taskId,
            cursor,
          })
          if (!active) return
          items.push(...page.items)
          const count = page.attachment_access?.unavailable_count
          if (typeof count === 'number') unavailable = Math.max(unavailable, count)
          const next = page.next_cursor ?? undefined
          if (next && seen.has(next)) throw new Error('Asset pagination did not advance')
          if (next) seen.add(next)
          cursor = next
        } while (cursor)
        if (active) setLoaded({ items, unavailable })
      } catch {
        if (active) setFailed(true)
      }
    })()
    return () => {
      active = false
    }
  }, [taskId, attempt])

  // A drawer that closes or moves to another Task stops its upload: the file would be attached
  // to a Task nobody is looking at any more.
  useEffect(() => {
    setDuplicateDecision(null)
    return () => {
      uploadAbort.current?.abort()
      for (const timer of duplicateDeleteTimers.current.values()) clearTimeout(timer)
      duplicateDeleteTimers.current.clear()
    }
  }, [taskId])

  const linkedHere = (item: AssetListItem) =>
    item.entity_links.some((link) => link.entity_type === 'task' && link.entity_id === taskId)
  /** True for a file the reader may only look at: locked in the DAM, or shared at a handover. */
  const isReadOnly = (item: AssetListItem) =>
    (item as { read_only?: boolean }).read_only === true || !linkedHere(item)

  const uploadFailure = (name: string, cause: unknown): string => {
    // The workspace's configured audio limit; the sentence /work uses for the same refusal.
    if (cause instanceof AssetApiError && cause.code === 'AUDIO_UPLOAD_FILE_SIZE_EXCEEDED') {
      const limitMb = cause.details?.limit_mb
      return work('media.codes.audioTooLarge', {
        limit: typeof limitMb === 'number' ? String(limitMb) : '?',
      })
    }
    if (cause instanceof AssetApiError && cause.code === 'UPLOAD_FILE_SIZE_EXCEEDED') {
      const limit = cause.details?.limit_bytes
      return t('uploadTooLarge', {
        name,
        limit: (typeof limit === 'number' ? formatFileSize(locale, limit) : null) ?? '?',
      })
    }
    return t('uploadFailed', { name })
  }

  const addFiles = async (files: File[], skipDuplicateFor?: File) => {
    if (files.length === 0 || uploadAbort.current) return
    setUploadError(null)
    setDuplicateCheckUnavailable(false)
    const controller = new AbortController()
    uploadAbort.current = controller
    let added = 0
    try {
      for (const [index, file] of files.entries()) {
        const waiting = files.length - index - 1
        const candidate = file !== skipDuplicateFor
        setUpload({
          name: file.name,
          loadedBytes: null,
          totalBytes: file.size,
          waiting,
          checkingDuplicates: candidate,
        })
        try {
          if (candidate) {
            try {
              const duplicateCheck = await checkAssetDuplicates(file)
              if (controller.signal.aborted) return
              if (duplicateCheck.status === 'unavailable') {
                setDuplicateCheckUnavailable(true)
              } else if (duplicateCheck.matches.length > 0) {
                setDuplicateDecision({
                  file,
                  matches: duplicateCheck.matches,
                  remaining: files.slice(index + 1),
                })
                return
              } else if (duplicateCheck.matches_count > 0) {
                setDuplicateCheckUnavailable(true)
              }
            } catch {
              if (controller.signal.aborted) return
              setDuplicateCheckUnavailable(true)
            }
          }

          if (controller.signal.aborted) return
          setUpload({ name: file.name, loadedBytes: null, totalBytes: file.size, waiting })
          const uploaded = await assetsAPI.uploadDirect(
            file,
            // The DAM's own upload with the DAM's link fields; the Task row is not written.
            { usage: 'dam', entity_links: [{ entity_type: 'task', entity_id: taskId }] },
            {
              signal: controller.signal,
              onProgress: ({ loadedBytes, totalBytes }) =>
                setUpload({
                  name: file.name,
                  loadedBytes,
                  totalBytes: totalBytes || file.size,
                  waiting,
                }),
            }
          )
          added += 1
          if (uploaded.duplicate_check_status) {
            setDuplicateCheckUnavailable(uploaded.duplicate_check_status === 'unavailable')
          }
          // `candidate` is false for the file already answered with "upload anyway".
          if (uploaded.duplicate_of && candidate) {
            setDuplicateDecision({
              file,
              matches: [
                {
                  ...uploaded.duplicate_of,
                  mime: uploaded.mime,
                  size_bytes: Number(uploaded.size_bytes),
                  confidence: 'exact',
                },
              ],
              remaining: files.slice(index + 1),
              uploadedAssetId: uploaded.id,
              postUpload: true,
            })
            break
          }
        } catch (cause) {
          if (controller.signal.aborted) break
          setUploadError(uploadFailure(file.name, cause))
          break
        }
      }
    } finally {
      if (uploadAbort.current === controller) uploadAbort.current = null
      setUpload(null)
      if (added > 0) setAttempt((value) => value + 1)
    }
  }

  const useExistingDuplicate = async (match: AssetDuplicateMatch) => {
    if (!duplicateDecision) return
    const { remaining, uploadedAssetId, postUpload } = duplicateDecision
    setDuplicateDecision(null)
    try {
      const asset = await assetsAPI.getAsset(match.asset_id)
      const links = asset.entity_links.map(({ entity_type, entity_id }) => ({
        entity_type,
        entity_id,
      }))
      if (!links.some((link) => link.entity_type === 'task' && link.entity_id === taskId)) {
        links.push({ entity_type: 'task', entity_id: taskId })
      }
      await assetsAPI.updateAsset(asset.id, { entity_links: links })
      setAttempt((value) => value + 1)
      if (postUpload && uploadedAssetId) {
        const pendingTimer = duplicateDeleteTimers.current.get(uploadedAssetId)
        if (pendingTimer) clearTimeout(pendingTimer)
        let undone = false
        const timer = setTimeout(() => {
          if (undone) return
          duplicateDeleteTimers.current.delete(uploadedAssetId)
          void assetsAPI
            .deleteAsset(uploadedAssetId)
            .catch(() => setUploadError(t('duplicateDeleteFailed')))
        }, 6_000)
        duplicateDeleteTimers.current.set(uploadedAssetId, timer)
        toast({
          title: t('duplicateDeleteScheduled', { name: duplicateDecision.file.name }),
          action: (
            <ToastAction
              altText={t('undo')}
              onClick={(event) => {
                event.preventDefault()
                undone = true
                const timer = duplicateDeleteTimers.current.get(uploadedAssetId)
                if (timer) clearTimeout(timer)
                duplicateDeleteTimers.current.delete(uploadedAssetId)
                toast({ title: t('duplicateDeleteUndone') })
              }}
            >
              {t('undo')}
            </ToastAction>
          ),
          duration: 6_000,
        })
      }
      if (remaining.length > 0) void addFiles(remaining)
    } catch {
      setUploadError(t('duplicateLinkFailed', { name: match.name }))
    }
  }

  const uploadDuplicateAnyway = () => {
    if (!duplicateDecision || duplicateDecision.postUpload) return
    const { file, remaining } = duplicateDecision
    setDuplicateDecision(null)
    void addFiles([file, ...remaining], file)
  }

  const keepBothDuplicate = () => {
    if (!duplicateDecision?.postUpload) return
    const { remaining } = duplicateDecision
    setDuplicateDecision(null)
    setAttempt((value) => value + 1)
    if (remaining.length > 0) void addFiles(remaining)
  }

  const setLinks = async (item: AssetListItem, links: AssetListItem['entity_links']) => {
    await assetsAPI.updateAsset(item.id, {
      entity_links: links.map((link) => ({
        entity_type: link.entity_type,
        entity_id: link.entity_id,
      })),
    })
    setAttempt((value) => value + 1)
  }

  /** Takes the file off this Task. It stays in the DAM with its other links; Undo puts it back. */
  const unlink = async (item: AssetListItem) => {
    const before = item.entity_links
    setUnlinkingId(item.id)
    setUnlinkFailed(false)
    try {
      await setLinks(
        item,
        before.filter((link) => !(link.entity_type === 'task' && link.entity_id === taskId))
      )
      toast({
        title: t('removed', { name: item.original_filename }),
        action: (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-work-el="task-attachment-undo"
            onClick={() => void setLinks(item, before).catch(() => setUnlinkFailed(true))}
          >
            {t('undo')}
          </Button>
        ),
        duration: 12_000,
      })
    } catch {
      setUnlinkFailed(true)
    } finally {
      setUnlinkingId(null)
    }
  }

  const size = (value: number | string | null) => {
    const bytes = Number(value)
    if (!Number.isFinite(bytes) || bytes <= 0) return t('sizeUnknown')
    return bytes < 1024 * 1024
      ? `${formatter.number(Math.max(1, Math.round(bytes / 1024)))} KB`
      : `${formatter.number(bytes / (1024 * 1024), { maximumFractionDigits: 1 })} MB`
  }

  const download = async (item: AssetListItem) => {
    setBusyId(item.id)
    setDownloadFailed(null)
    try {
      const file = await assetsAPI.fetchAssetFile(item.id)
      const url = URL.createObjectURL(file.blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = file.filename
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch {
      // The grant is rechecked on every download; it may have ended since the list was read.
      setDownloadFailed(item.id)
      setAttempt((value) => value + 1)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className={styles.section} data-work-el="task-attachments">
      <div className={styles.header}>
        <h2 className={styles.title}>{t('title')}</h2>
        <input
          ref={fileInput}
          type="file"
          multiple
          className={styles.fileInput}
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            void addFiles(files)
          }}
        />
        <span className={styles.addAction}>
          <Button
            variant="ghost"
            size="sm"
            hitArea="always"
            iconOnly
            icon="action.create"
            aria-label={t('add')}
            title={t('add')}
            disabled={upload !== null}
            data-work-el="task-attachment-add"
            onClick={() => fileInput.current?.click()}
          />
        </span>
      </div>
      {upload ? (
        <p className={styles.state} role="status" data-work-el="task-attachment-upload">
          <span className={styles.uploadName}>{upload.name}</span>{' '}
          <span>
            {upload.loadedBytes !== null && upload.totalBytes > 0
              ? t('uploadProgress', {
                  percent: Math.min(
                    100,
                    Math.floor((upload.loadedBytes / upload.totalBytes) * 100)
                  ),
                  sent: formatFileSize(locale, upload.loadedBytes) ?? '?',
                  total: formatFileSize(locale, upload.totalBytes) ?? '?',
                })
              : upload.checkingDuplicates
                ? t('duplicateChecking')
                : t('uploadStarting')}
            {upload.waiting > 0 ? ` · ${t('uploadWaiting', { count: upload.waiting })}` : ''}
          </span>{' '}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-work-el="task-attachment-upload-cancel"
            onClick={() => uploadAbort.current?.abort()}
          >
            {t('uploadCancel')}
          </Button>
        </p>
      ) : null}
      {uploadError ? (
        <p className={styles.state} role="alert" data-work-el="task-attachment-upload-error">
          {uploadError}
        </p>
      ) : null}
      {duplicateCheckUnavailable ? (
        <p
          className={styles.state}
          role="status"
          data-work-el="task-attachment-duplicate-unavailable"
        >
          {t('duplicateCheckUnavailable')}
        </p>
      ) : null}
      {duplicateDecision ? (
        <div className={styles.state} role="group" data-work-el="task-attachment-duplicate-choice">
          <p>
            {duplicateDecision.postUpload
              ? t('duplicateUploadedQuestion', {
                  name: duplicateDecision.matches[0]?.name ?? duplicateDecision.file.name,
                })
              : t('duplicateQuestion', {
                  name: duplicateDecision.file.name,
                  count: duplicateDecision.matches.length,
                })}
          </p>
          <ul>
            {duplicateDecision.matches.map((match) => (
              <li key={match.asset_id}>
                {match.name} ·{' '}
                {formatter.dateTime(new Date(match.uploaded_at), { dateStyle: 'medium' })}{' '}
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() => void useExistingDuplicate(match)}
                >
                  {t('useExisting')}
                </Button>
              </li>
            ))}
          </ul>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            onClick={duplicateDecision.postUpload ? keepBothDuplicate : uploadDuplicateAnyway}
          >
            {duplicateDecision.postUpload ? t('keepBoth') : t('uploadAnyway')}
          </Button>
        </div>
      ) : null}
      {failed ? (
        <p className={styles.state} role="alert">
          {t('failed')}{' '}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t('retry')}
          </Button>
        </p>
      ) : null}
      {loaded && loaded.items.length > 0 ? (
        <ul className={styles.list}>
          {loaded.items.map((item) => {
            const row = (action: ReactNode, status: ReactNode) => (
              <li key={item.id} className={styles.row} data-work-el="task-attachment">
                <span className={styles.text}>
                  <span className={styles.name}>{item.original_filename}</span>
                  <span className={styles.meta}>
                    {size(item.current_version_info?.size_bytes ?? item.size_bytes)}
                    {isReadOnly(item) ? ` · ${t('readOnly')}` : ''}
                  </span>
                </span>
                <span className={styles.actions}>
                  {action}
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    loading={busyId === item.id}
                    disabled={busyId !== null && busyId !== item.id}
                    onClick={() => void download(item)}
                  >
                    {t('download')}
                  </Button>
                  {linkedHere(item) && !isReadOnly(item) ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      loading={unlinkingId === item.id}
                      disabled={unlinkingId !== null && unlinkingId !== item.id}
                      data-work-el="task-attachment-remove"
                      onClick={() => void unlink(item)}
                    >
                      {t('remove')}
                    </Button>
                  ) : null}
                </span>
                {status}
              </li>
            )
            // The job reads a recording only for the person who owns the file.
            const withPresentation =
              viewerId !== null && item.owner_id === viewerId && isRecording(item.mime)
            return (
              <TaskAttachmentPlayback key={item.id} item={item}>
                {({ action: play, status: playStatus }) =>
                  withPresentation ? (
                    <TaskAttachmentPresentation key={item.id} item={item} taskId={taskId}>
                      {({ action, status }) =>
                        // Both actions share the row's one action area, both status lines sit
                        // under the row.
                        row(
                          <>
                            {play}
                            {action}
                          </>,
                          <>
                            {playStatus}
                            {status}
                          </>
                        )
                      }
                    </TaskAttachmentPresentation>
                  ) : (
                    row(play, playStatus)
                  )
                }
              </TaskAttachmentPlayback>
            )
          })}
        </ul>
      ) : null}
      {downloadFailed ? (
        <p className={styles.state} role="alert">
          {t('downloadFailed')}
        </p>
      ) : null}
      {unlinkFailed ? (
        <p className={styles.state} role="alert">
          {t('removeFailed')}
        </p>
      ) : null}
      {loaded && loaded.unavailable > 0 ? (
        <p className={styles.state} data-work-el="task-attachments-unavailable">
          {t('unavailable', { count: loaded.unavailable })}
        </p>
      ) : null}
    </section>
  )
}
