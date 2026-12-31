'use client'

/**
 * Files waiting in the composer.
 *
 * The composer's chip row is presentational (`ComposerUploads`); this hook is its owner: it runs
 * each transfer, reports real sent bytes, and hands the finished uploads (their drafts) to the send
 * path. The shared per-message ceilings defer excess files without discarding them; workspace
 * limits and Core refusals are worded by `chatUploadRejectionFromError`.
 *
 * - **One request per file, no resume.** The upload is a single request; a dropped or cancelled
 *   upload starts again from zero when retried. The chip says what was sent, never an estimate.
 * - **A file needs a conversation.** Core stores a chat upload against a thread, so the first file
 *   of a new conversation creates the thread through `ensureThread` — once, however many files
 *   were picked together.
 * - **Chips belong to the conversation they were added in.** Switching conversations hides them;
 *   coming back shows them again. A running transfer is not interrupted by navigation inside chat.
 */

import {
  CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE,
  CHAT_UPLOAD_HARD_MAX_AGGREGATE_BYTES,
} from '@sara/contracts'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { ChatUploadAttachment } from '@/lib/chat-queries'
import { checkAssetDuplicates, type AssetDuplicateMatch } from '@/lib/api/assets'
import {
  cancelChatUpload,
  chatUploadRejectionFromError,
  isChatAudioFile,
  uploadChatFile,
  validateChatUploadFile,
  type ChatUploadLimits,
  type ChatUploadRejection,
} from '@/lib/chat-upload'
import { readImageSize, rememberImageRatio } from '../model/image-ratios'

export interface ChatUploadItem {
  id: string
  name: string
  sizeBytes: number
  isAudio: boolean
  status: 'checking' | 'uploading' | 'needs-choice' | 'ready' | 'failed'
  /**
   * Bytes of the FILE the browser has sent; null before the first progress report. Never more than
   * `sizeBytes`: the request also carries form fields and boundaries, which are not file bytes.
   */
  loadedBytes: number | null
  /** Everything was sent; the server is storing the file and has not answered yet. */
  saving: boolean
  rejection: ChatUploadRejection | null
  /** True when trying again can help (not for a file that is too large or of the wrong type). */
  canRetry: boolean
  duplicateMatches: AssetDuplicateMatch[]
  duplicateMatchCount: number
  duplicateState: 'pre-upload' | 'post-upload' | null
  duplicateCheckUnavailable: boolean
  /** Object URL of the picked image for the chip thumbnail; null for other files and restored chips. */
  previewUrl: string | null
}

interface InternalItem extends ChatUploadItem {
  draftKey?: string
  /** '' while the conversation is still being created. */
  threadId: string
  actorUserId: string | null
  draftGeneration: number
  tenantScopeId: string | null
  file: File | null
  attachment: ChatUploadAttachment | null
  controller: AbortController | null
  candidateFingerprint: string | null
}

export interface UseChatUploadsOptions {
  draftKey?: string
  threadId: string
  tenantScopeId: string | null
  actorUserId: string | null
  limits: ChatUploadLimits
  /** Returns the conversation to upload into, creating it when there is none yet. */
  ensureThread: (firstFile: File) => Promise<string>
  onExistingAsset?: (match: AssetDuplicateMatch) => void
  onDiscardUploadedAsset?: (assetId: string, name: string) => void
}

export interface ChatUploadsController {
  /** Chips of the visible conversation, in the order they were added. */
  items: ChatUploadItem[]
  /** Finished uploads of the visible conversation, ready to be attached to the next turn. */
  readyAttachments: ChatUploadAttachment[]
  isUploading: boolean
  addFiles: (files: readonly File[]) => void
  cancel: (id: string) => void
  retry: (id: string) => void
  remove: (id: string) => void
  /** The turn took these uploads; their chips leave the composer. */
  markAttached: (attachments: readonly ChatUploadAttachment[]) => void
  /** The turn was not stored; its uploads are chips again. */
  restore: (
    attachments: readonly ChatUploadAttachment[],
    threadId: string,
    tenantScopeId: string | null,
    draftKey?: string
  ) => void
  useExisting: (id: string) => AssetDuplicateMatch | null
  uploadDuplicateAnyway: (id: string) => void
  keepBoth: (id: string) => void
}

function nextId(): string {
  return globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2, 12)
}

/**
 * The request's progress as bytes of the file. The browser counts the whole multipart body (form
 * fields and boundaries included), which is larger than the file — a 418-byte file once read
 * "1,4 kB von 418 Byte". The share of the request that was sent is applied to the file's size and
 * the result never exceeds it.
 */
export function fileBytesSent(
  progress: { loadedBytes: number; totalBytes: number },
  fileSize: number
): number {
  if (!(progress.totalBytes > 0) || !(fileSize > 0)) return 0
  const share = Math.min(1, Math.max(0, progress.loadedBytes / progress.totalBytes))
  return Math.min(fileSize, Math.floor(share * fileSize))
}

const RETRYABLE_KEYS: ReadonlySet<string> = new Set([
  'chat.uploads.rejected.noAnswer',
  'chat.uploads.rejected.cancelled',
  'chat.uploads.rejected.connection',
  'chat.uploads.rejected.server',
  'chat.uploads.rejected.waitingBytes',
  'chat.uploads.rejected.waitingCount',
  'chat.uploads.rejected.workspaceBytes',
])

export function useChatUploads(options: UseChatUploadsOptions): ChatUploadsController {
  const [items, setItems] = useState<InternalItem[]>([])
  const optionsRef = useRef(options)
  optionsRef.current = options
  const itemsRef = useRef(items)
  itemsRef.current = items
  /** One thread creation for all files picked together. */
  const threadPromiseRef = useRef<Promise<string> | null>(null)
  const draftGeneration = useRef(0)
  const createdDraftThread = useRef('')
  const previousScope = useRef({
    threadId: options.threadId,
    tenantScopeId: options.tenantScopeId,
    actorUserId: options.actorUserId,
  })
  const previous = previousScope.current
  if (
    previous.tenantScopeId !== options.tenantScopeId ||
    previous.actorUserId !== options.actorUserId ||
    (previous.threadId && previous.threadId !== options.threadId)
  ) {
    threadPromiseRef.current = null
    createdDraftThread.current = ''
    draftGeneration.current += 1
  }
  previousScope.current = {
    threadId: options.threadId,
    tenantScopeId: options.tenantScopeId,
    actorUserId: options.actorUserId,
  }
  const rememberedChoices = useRef(
    new Map<string, { choice: 'existing' | 'upload'; match?: AssetDuplicateMatch }>()
  )
  const rememberedActorUserId = useRef(options.actorUserId)
  if (rememberedActorUserId.current !== options.actorUserId) {
    rememberedChoices.current.clear()
    rememberedActorUserId.current = options.actorUserId
  }

  const patch = useCallback((id: string, change: Partial<InternalItem>) => {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...change } : item)))
  }, [])

  const run = useCallback(
    async (
      id: string,
      file: File,
      knownThreadId: string,
      duplicateCheckUnavailable = false,
      /** The reader already chose to upload this file despite a match: never ask again. */
      duplicateAccepted = false
    ) => {
      const controller = new AbortController()
      patch(id, {
        status: 'uploading',
        loadedBytes: null,
        saving: false,
        rejection: null,
        duplicateCheckUnavailable,
        controller,
        file,
      })
      try {
        let threadId = knownThreadId
        const origin = itemsRef.current.find((item) => item.id === id)
        if (
          !threadId &&
          (!origin ||
            origin.draftGeneration !== draftGeneration.current ||
            origin.actorUserId !== optionsRef.current.actorUserId)
        )
          throw new DOMException('cancelled', 'AbortError')
        if (!threadId) {
          if (!threadPromiseRef.current) {
            const scope = optionsRef.current
            const generation = draftGeneration.current
            threadPromiseRef.current = scope
              .ensureThread(file)
              .then((createdThreadId) => {
                if (generation === draftGeneration.current)
                  createdDraftThread.current = createdThreadId
                setItems((current) =>
                  current.map((item) =>
                    !item.threadId &&
                    item.draftGeneration === generation &&
                    item.actorUserId === scope.actorUserId &&
                    item.tenantScopeId === scope.tenantScopeId
                      ? { ...item, threadId: createdThreadId }
                      : item
                  )
                )
                return createdThreadId
              })
              .catch((error) => {
                if (generation === draftGeneration.current) threadPromiseRef.current = null
                throw error
              })
          }
          threadId = await threadPromiseRef.current
          const { actorUserId, tenantScopeId } = optionsRef.current
          const actorScope = `${actorUserId ?? 'anonymous'}:${tenantScopeId ?? ''}`
          const draftPrefix = `${actorScope}:draft:`
          for (const [key, choice] of rememberedChoices.current) {
            if (key.startsWith(draftPrefix)) {
              rememberedChoices.current.set(
                `${actorScope}:${threadId}:${key.slice(draftPrefix.length)}`,
                choice
              )
            }
          }
          patch(id, { threadId })
        }
        if (
          controller.signal.aborted ||
          origin?.actorUserId !== optionsRef.current.actorUserId ||
          origin?.tenantScopeId !== optionsRef.current.tenantScopeId ||
          (!knownThreadId && origin?.draftGeneration !== draftGeneration.current)
        )
          throw new DOMException('cancelled', 'AbortError')
        const attachment = await uploadChatFile({
          file,
          threadId,
          limits: optionsRef.current.limits,
          signal: controller.signal,
          onProgress: (progress) => patch(id, { loadedBytes: fileBytesSent(progress, file.size) }),
          onSent: () => patch(id, { loadedBytes: file.size, saving: true }),
        })
        const duplicateOf = duplicateAccepted ? null : (attachment.duplicate_of ?? null)
        patch(id, {
          status: duplicateOf ? 'needs-choice' : 'ready',
          saving: false,
          attachment,
          duplicateMatches: duplicateOf
            ? [
                {
                  ...duplicateOf,
                  mime: attachment.mime,
                  size_bytes: attachment.size_bytes,
                  confidence: 'exact',
                },
              ]
            : [],
          duplicateMatchCount: duplicateOf ? 1 : 0,
          duplicateState: duplicateOf ? 'post-upload' : null,
          duplicateCheckUnavailable:
            duplicateCheckUnavailable || attachment.duplicate_check_status === 'unavailable',
          loadedBytes: file.size,
          controller: null,
          file: null,
          threadId,
        })
      } catch (error) {
        const rejection = chatUploadRejectionFromError(error, file)
        patch(id, {
          status: 'failed',
          saving: false,
          rejection,
          canRetry: RETRYABLE_KEYS.has(rejection.messageKey),
          controller: null,
        })
      }
    },
    [patch]
  )

  const checkAndRun = useCallback(
    async (id: string, file: File, knownThreadId: string) => {
      const checkController = new AbortController()
      const existingAsset = optionsRef.current.onExistingAsset
      patch(id, { controller: checkController })
      try {
        const result = await checkAssetDuplicates(file)
        if (checkController.signal.aborted || !itemsRef.current.some((item) => item.id === id)) {
          return
        }
        const { actorUserId, tenantScopeId, threadId } = optionsRef.current
        const actorScope = `${actorUserId ?? 'anonymous'}:${tenantScopeId ?? ''}`
        const scope = `${actorScope}:${threadId || knownThreadId || 'draft'}`
        const fingerprint = result.candidate_fingerprint ?? null
        const rememberedKey = actorUserId && fingerprint ? `${scope}:${fingerprint}` : null
        const remembered = rememberedKey ? rememberedChoices.current.get(rememberedKey) : null
        if (remembered?.choice === 'existing' && remembered.match) {
          const stillReadableMatch =
            result.status === 'checked'
              ? result.matches.find((match) => match.asset_id === remembered.match?.asset_id)
              : undefined
          if (stillReadableMatch) {
            existingAsset?.(stillReadableMatch)
            setItems((current) => current.filter((item) => item.id !== id))
            return
          }
          if (rememberedKey) rememberedChoices.current.delete(rememberedKey)
        }
        if (remembered?.choice === 'upload') {
          void run(id, file, knownThreadId, false, true)
          return
        }
        if (result.status === 'checked' && result.matches.length > 0) {
          patch(id, {
            status: 'needs-choice',
            duplicateMatches: result.matches,
            duplicateMatchCount: Math.max(result.matches_count, result.matches.length),
            duplicateState: 'pre-upload',
            duplicateCheckUnavailable: false,
            candidateFingerprint: fingerprint,
          })
          return
        }
        void run(
          id,
          file,
          knownThreadId,
          result.status === 'unavailable' ||
            (result.matches_count > 0 && result.matches.length === 0)
        )
      } catch {
        if (checkController.signal.aborted || !itemsRef.current.some((item) => item.id === id)) {
          return
        }
        /* A failed hint never claims no duplicate exists; the upload response remains authoritative. */
        void run(id, file, knownThreadId, true)
      }
    },
    [patch, run]
  )

  const addFiles = useCallback(
    (files: readonly File[]) => {
      const { tenantScopeId, limits, actorUserId } = optionsRef.current
      const draftKey = options.draftKey
      const threadId = optionsRef.current.threadId || createdDraftThread.current
      const selected = itemsRef.current.filter(
        (item) =>
          (item.threadId === threadId ||
            (!item.threadId && item.draftGeneration === draftGeneration.current)) &&
          item.tenantScopeId === tenantScopeId &&
          item.actorUserId === actorUserId && item.draftKey === draftKey &&
          (threadId || item.draftGeneration === draftGeneration.current) &&
          item.status !== 'failed'
      )
      let count = selected.length
      let bytes = selected.reduce((sum, item) => sum + item.sizeBytes, 0)
      for (const file of files) {
        const id = nextId()
        let rejection = validateChatUploadFile(file, limits)
        const deferred =
          !rejection &&
          (count >= CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE ||
            bytes + file.size > CHAT_UPLOAD_HARD_MAX_AGGREGATE_BYTES)
        if (deferred) rejection = { messageKey: 'chat.uploads.rejected.deferred' }
        if (!rejection) {
          count += 1
          bytes += file.size
        }
        const base: InternalItem = {
          id, draftKey,
          name: file.name,
          sizeBytes: file.size,
          isAudio: isChatAudioFile(file),
          status: rejection ? 'failed' : 'checking',
          loadedBytes: null,
          saving: false,
          rejection,
          canRetry: deferred,
          threadId,
          actorUserId,
          draftGeneration: draftGeneration.current,
          tenantScopeId,
          file: rejection && !deferred ? null : file,
          attachment: null,
          controller: null,
          duplicateMatches: [],
          duplicateMatchCount: 0,
          duplicateState: null,
          duplicateCheckUnavailable: false,
          previewUrl: !rejection && file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
          candidateFingerprint: null,
        }
        itemsRef.current = [...itemsRef.current, base]
        setItems((current) => [...current, base])
        if (!rejection) void checkAndRun(id, file, threadId)
      }
    },
    [checkAndRun, options.draftKey]
  )

  const cancel = useCallback((id: string) => {
    const item = itemsRef.current.find((candidate) => candidate.id === id)
    item?.controller?.abort()
    if (item?.status === 'checking') {
      setItems((current) => current.filter((candidate) => candidate.id !== id))
    }
  }, [])

  const retry = useCallback(
    (id: string) => {
      const item = itemsRef.current.find((candidate) => candidate.id === id)
      if (!item?.file || item.status !== 'failed') return
      const selected = itemsRef.current.filter(
        (candidate) =>
          candidate.id !== id &&
          candidate.threadId === item.threadId &&
          candidate.tenantScopeId === item.tenantScopeId &&
          candidate.actorUserId === item.actorUserId && candidate.draftKey === item.draftKey &&
          candidate.status !== 'failed'
      )
      if (
        selected.length >= CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE ||
        selected.reduce((sum, candidate) => sum + candidate.sizeBytes, item.file.size) >
          CHAT_UPLOAD_HARD_MAX_AGGREGATE_BYTES
      ) {
        patch(id, { rejection: { messageKey: 'chat.uploads.rejected.deferred' } })
        return
      }
      itemsRef.current = itemsRef.current.map((candidate) =>
        candidate.id === id ? { ...candidate, status: 'checking', rejection: null } : candidate
      )
      patch(id, { status: 'checking', rejection: null })
      void checkAndRun(id, item.file, item.threadId || optionsRef.current.threadId)
    },
    [checkAndRun, patch]
  )

  const useExisting = useCallback((id: string): AssetDuplicateMatch | null => {
    const item = itemsRef.current.find((candidate) => candidate.id === id)
    const match = item?.duplicateMatches[0]
    if (!item || !match) return null
    if (item.duplicateState === 'post-upload' && item.attachment) {
      optionsRef.current.onDiscardUploadedAsset?.(item.attachment.asset_id, item.name)
    }
    const actorUserId = optionsRef.current.actorUserId
    const actorScope = `${actorUserId ?? 'anonymous'}:${item.tenantScopeId ?? ''}`
    const scope = `${actorScope}:${item.threadId || 'draft'}`
    if (actorUserId && item.candidateFingerprint) {
      rememberedChoices.current.set(`${scope}:${item.candidateFingerprint}`, {
        choice: 'existing',
        match,
      })
    }
    setItems((current) => current.filter((candidate) => candidate.id !== id))
    return match
  }, [])

  const uploadDuplicateAnyway = useCallback(
    (id: string) => {
      const item = itemsRef.current.find((candidate) => candidate.id === id)
      if (!item?.file || item.duplicateState !== 'pre-upload') return
      const actorUserId = optionsRef.current.actorUserId
      const actorScope = `${actorUserId ?? 'anonymous'}:${item.tenantScopeId ?? ''}`
      const scope = `${actorScope}:${item.threadId || 'draft'}`
      if (actorUserId && item.candidateFingerprint) {
        rememberedChoices.current.set(`${scope}:${item.candidateFingerprint}`, { choice: 'upload' })
      }
      void run(id, item.file, item.threadId || optionsRef.current.threadId, false, true)
    },
    [run]
  )

  const keepBoth = useCallback((id: string) => {
    const item = itemsRef.current.find((candidate) => candidate.id === id)
    if (!item?.attachment || item.duplicateState !== 'post-upload') return
    setItems((current) =>
      current.map((candidate) =>
        candidate.id === id
          ? { ...candidate, status: 'ready', duplicateState: null, duplicateMatches: [] }
          : candidate
      )
    )
  }, [])

  const remove = useCallback((id: string) => {
    const item = itemsRef.current.find((candidate) => candidate.id === id)
    if (!item) return
    item.controller?.abort()
    /* A finished upload that is not sent gives its place in the waiting allowance back. */
    if (item.attachment)
      void cancelChatUpload(item.attachment.upload_draft_id).catch(() => undefined)
    setItems((current) => current.filter((candidate) => candidate.id !== id))
  }, [])

  const markAttached = useCallback((attachments: readonly ChatUploadAttachment[]) => {
    const taken = new Set(attachments.map((attachment) => attachment.upload_draft_id))
    setItems((current) =>
      current.filter((item) => !item.attachment || !taken.has(item.attachment.upload_draft_id))
    )
  }, [])

  const restore = useCallback(
    (
      attachments: readonly ChatUploadAttachment[],
      threadId: string,
      tenantScopeId: string | null,
      draftKey?: string
    ) => {
      setItems((current) => [
        ...current,
        ...attachments
          .filter(
            (attachment) =>
              !current.some(
                (item) => item.attachment?.upload_draft_id === attachment.upload_draft_id
              )
          )
          .map<InternalItem>((attachment) => ({
            id: nextId(), draftKey,
            name: attachment.filename,
            sizeBytes: attachment.size_bytes,
            isAudio: isChatAudioFile({ type: attachment.mime }),
            status: 'ready',
            loadedBytes: attachment.size_bytes,
            saving: false,
            rejection: null,
            canRetry: false,
            threadId,
            actorUserId: optionsRef.current.actorUserId,
            draftGeneration: draftGeneration.current,
            tenantScopeId,
            file: null,
            attachment,
            controller: null,
            duplicateMatches: [],
            duplicateMatchCount: 0,
            duplicateState: null,
            duplicateCheckUnavailable: attachment.duplicate_check_status === 'unavailable',
            previewUrl: null,
            candidateFingerprint: null,
          })),
      ])
    },
    []
  )

  /* Leaving chat ends the transfers this screen owns; the files are not half-stored anywhere. */
  useEffect(
    () => () => {
      for (const item of itemsRef.current) item.controller?.abort()
    },
    []
  )

  /* A thumbnail's object URL lives exactly as long as its chip: it is released when the chip is
     removed or sent, and for every chip when the screen is left. */
  const previewUrls = useRef(new Set<string>())
  useEffect(() => {
    const live = new Set<string>()
    for (const item of items) if (item.previewUrl) live.add(item.previewUrl)
    for (const url of live) previewUrls.current.add(url)
    for (const url of [...previewUrls.current]) {
      if (live.has(url)) continue
      URL.revokeObjectURL(url)
      previewUrls.current.delete(url)
    }
  }, [items])
  /* The sent message shows its pictures in rows built from their shapes. The composer has the file already, so the
     shape is known before Core has made the thumbnail, and the rows of a message just sent do not move. */
  const measured = useRef(new Set<string>())
  useEffect(() => {
    for (const { previewUrl, attachment } of items) {
      if (!previewUrl || !attachment || measured.current.has(attachment.asset_id)) continue
      measured.current.add(attachment.asset_id)
      void readImageSize(previewUrl).then((size) => {
        if (size) rememberImageRatio(attachment.asset_id, size.width, size.height)
      })
    }
  }, [items])
  useEffect(
    () => () => {
      for (const url of previewUrls.current) URL.revokeObjectURL(url)
      previewUrls.current.clear()
    },
    []
  )

  const { threadId, tenantScopeId } = options
  return useMemo(() => {
    /* A chip added before its conversation existed (threadId '') shows on the blank screen and
       follows the conversation once it is created. */
    const visible = items.filter(
      (item) =>
        item.tenantScopeId === tenantScopeId &&
        item.actorUserId === options.actorUserId && item.draftKey === options.draftKey &&
        (item.threadId || item.draftGeneration === draftGeneration.current) &&
        item.threadId === (threadId || createdDraftThread.current)
    )
    return {
      items: visible.map(
        ({
          id,
          name,
          sizeBytes,
          isAudio,
          status,
          loadedBytes,
          saving,
          rejection,
          canRetry,
          duplicateMatches,
          duplicateMatchCount,
          duplicateState,
          duplicateCheckUnavailable,
          previewUrl,
        }) => ({
          id,
          name,
          sizeBytes,
          isAudio,
          status,
          loadedBytes,
          saving,
          rejection,
          canRetry,
          duplicateMatches,
          duplicateMatchCount,
          duplicateState,
          duplicateCheckUnavailable,
          previewUrl,
        })
      ),
      readyAttachments: visible.flatMap((item) =>
        item.status === 'ready' && item.attachment ? [item.attachment] : []
      ),
      isUploading: visible.some(
        (item) => item.status === 'uploading' || item.status === 'checking'
      ),
      addFiles,
      cancel,
      retry,
      remove,
      markAttached,
      restore,
      useExisting,
      uploadDuplicateAnyway,
      keepBoth,
    }
  }, [
    addFiles,
    cancel,
    options.actorUserId,
    options.draftKey,
    items,
    keepBoth,
    markAttached,
    remove,
    restore,
    retry,
    tenantScopeId,
    threadId,
    uploadDuplicateAnyway,
    useExisting,
  ])
}
