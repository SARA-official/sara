'use client'

/**
 * "Audio → Präsentation" jobs of the recordings attached to one conversation.
 *
 * The conversation knows its recordings from the messages' own attachments, so the jobs are read
 * per recording (`GET /api/audio-presentations?asset_id=`). Nothing is kept in the browser: after a
 * reload, or after the reader was somewhere else, the same reads show the same state.
 *
 * Three rules:
 *
 * - **Quiet polling, only while something runs.** A recording with an unfinished job is re-read
 *   every few seconds; a recording without one is not polled at all.
 * - **The card arrives without a reload.** There is no push for thread messages, so the moment a
 *   job reaches a final state the conversation's message read is invalidated — the mechanism the
 *   evidence-research run uses for its own delivery.
 * - **A job SARA starts is noticed.** SARA starts the job through a tool during a turn, after the
 *   recording was first read. `refreshKey` changes whenever the conversation changes (a new row, a
 *   finished stream) and re-reads the recordings once.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import {
  audioPresentationsApi,
  isAudioPresentationJobFinished,
  type AudioPresentationJob,
  type AudioPresentationNeedsChoiceResult,
} from '@/lib/api/audio-presentations'
import {
  useAudioPresentationTemplateChoices,
  type AudioPresentationTemplateChoices,
} from '@/features/work/work-audio-presentation'
import { presentationStartError } from '@/features/work/WorkAudioPresentation'

import { chatScreenQueryKeys } from '../model/query-keys'

/** How often a running job is re-read. */
export const AUDIO_PRESENTATION_POLL_MS = 5_000
/**
 * Core writes the card and then closes the job, in two steps. A second read shortly after the final
 * state covers a card that is stored a moment after the state the poll saw.
 */
const CARD_FOLLOW_UP_MS = 4_000

export const audioPresentationQueryKeys = {
  all: ['audio-presentations'] as const,
  conversation: (tenantId: string | null, conversationId: string) =>
    ['audio-presentations', tenantId, 'conversation', conversationId] as const,
  asset: (tenantId: string | null, assetId: string) =>
    ['audio-presentations', tenantId, 'asset', assetId] as const,
}

type AssetPresentationJob = AudioPresentationJob & { asset_id: string }

export interface AudioPresentationChatState {
  /** The newest job of each recording, by recording (asset id). */
  latestJobByAssetId: ReadonlyMap<string, AssetPresentationJob>
  /** All jobs returned for this conversation, including text jobs without an asset id. */
  jobs: readonly AudioPresentationJob[]
  /** Every job that produced a deck, by the deck's revision ref — how a card finds its job. */
  jobByRevisionRef: ReadonlyMap<string, AudioPresentationJob>
  /** What the status line shows: unfinished jobs, and the newest job of a recording when it did not end `done`. */
  visibleJobs: readonly AudioPresentationJob[]
  /** Name of a template by key; null while unknown (the key is shown instead, never a guess). */
  templateName: (key: string) => string | null
  /**
   * The reader can open Settings → Prozesse. False for a member: the page answers them with a
   * refusal, so no link leads there.
   */
  canOpenProcessSettings: boolean
  /** The templates a member can choose from and the workspace default; null while not read. */
  templateChoices: AudioPresentationTemplateChoices | null
  /** Starts a job for a recording of this conversation with the workspace's default template. */
  start: (assetId: string, template?: string, outputs?: Array<'pptx' | 'pdf'>) => void
  transcriptChoice: {
    template?: string
    outputs?: Array<'pptx' | 'pdf'>
    result: AudioPresentationNeedsChoiceResult
    requestedAt: string
  } | null
  chooseTranscript: (choice: 'reuse' | 'fresh') => void
  cancel: (jobId: string) => void
  /** Recording or job the reader just acted on; its control is disabled until the answer is in. */
  pendingId: string | null
  /** The last start or cancel refusal, localized when known and otherwise kept as Core sent it. */
  actionError: { id: string; message: string } | null
}

const EMPTY_STATE: AudioPresentationChatState = {
  latestJobByAssetId: new Map(),
  jobs: [],
  jobByRevisionRef: new Map(),
  visibleJobs: [],
  templateName: () => null,
  templateChoices: null,
  canOpenProcessSettings: false,
  start: () => undefined,
  transcriptChoice: null,
  chooseTranscript: () => undefined,
  cancel: () => undefined,
  pendingId: null,
  actionError: null,
}

const AudioPresentationChatContext = createContext<AudioPresentationChatState>(EMPTY_STATE)

export const AudioPresentationChatProvider = AudioPresentationChatContext.Provider

export function useAudioPresentationChat(): AudioPresentationChatState {
  return useContext(AudioPresentationChatContext)
}

function newestFirst(jobs: readonly AudioPresentationJob[]): AudioPresentationJob[] {
  return [...jobs].sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))
}

/**
 * Pure selection of what the conversation shows, kept apart from the hook so it can be tested
 * without a query client.
 */
export function selectAudioPresentationJobs(
  jobLists: ReadonlyArray<readonly AudioPresentationJob[]>
): {
  latestJobByAssetId: Map<string, AssetPresentationJob>
  jobByRevisionRef: Map<string, AudioPresentationJob>
  visibleJobs: AudioPresentationJob[]
  jobs: AudioPresentationJob[]
} {
  const latestJobByAssetId = new Map<string, AssetPresentationJob>()
  const jobByRevisionRef = new Map<string, AudioPresentationJob>()
  const visibleJobs: AudioPresentationJob[] = []
  const allJobs = newestFirst(jobLists.flat())
  const newestByAsset = new Map<string, AssetPresentationJob>()
  const textJobs: AudioPresentationJob[] = []
  for (const job of allJobs) {
    const revisionRef = job.artifact?.revision_ref
    if (revisionRef && !jobByRevisionRef.has(revisionRef)) jobByRevisionRef.set(revisionRef, job)
    if (job.asset_id === null) textJobs.push(job)
    else if (!newestByAsset.has(job.asset_id)) {
      newestByAsset.set(job.asset_id, job as AssetPresentationJob)
    }
  }
  for (const [assetId, latest] of newestByAsset) {
    latestJobByAssetId.set(assetId, latest)
    /* Keep the failed attempt readable after its retry succeeds beside the finished deck. */
    if (latest.status !== 'done' || latest.retry) visibleJobs.push(latest)
  }
  /* A later run must not erase an earlier failure from the conversation's readable history. The
     pane groups these failed attempts under its existing disclosure; the newest job still owns the
     recording's current state and a completed deck remains represented by its artifact card. */
  const visibleJobIds = new Set(visibleJobs.map((job) => job.job_id))
  visibleJobs.push(
    ...allJobs.filter(
      (job) =>
        job.asset_id !== null && (job.status === 'failed' || job.retry) && !visibleJobIds.has(job.job_id)
    )
  )
  visibleJobs.push(...textJobs.filter((job) => job.status !== 'done' || job.retry))

  visibleJobs.sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at))
  return { latestJobByAssetId, jobByRevisionRef, visibleJobs, jobs: allJobs }
}

export interface UseAudioPresentationJobsOptions {
  threadId: string
  tenantScopeId: string | null
  /** Recordings attached to this conversation's messages. */
  assetIds: readonly string[]
  /** A persisted artifact card can exist without an audio asset or audio job (text/document/manual deck). */
  hasPresentationCard?: boolean
  /** Changes whenever the conversation changed; the recordings are re-read once for each change. */
  refreshKey: string
  /** The reader can open Settings → Prozesse; links into it are offered only then. */
  canOpenProcessSettings?: boolean
}

export function useAudioPresentationJobs({
  threadId,
  tenantScopeId,
  assetIds,
  hasPresentationCard = false,
  refreshKey,
  canOpenProcessSettings = false,
}: UseAudioPresentationJobsOptions): AudioPresentationChatState {
  const queryClient = useQueryClient()
  const tWork = useTranslations('work.presentation')
  const tChat = useTranslations('chat.audioPresentation')
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null)
  const [transcriptChoice, setTranscriptChoice] = useState<{
    template?: string
    outputs?: Array<'pptx' | 'pdf'>
    result: AudioPresentationNeedsChoiceResult
    requestedAt: string
  } | null>(null)
  const choiceAssetRef = useRef<string | null>(null)
  const choiceThreadRef = useRef<string | null>(null)

  const actionErrorMessage = useCallback(
    (error: unknown, action: 'start' | 'cancel') => {
      const details = error && typeof error === 'object' ? (error as { code?: unknown }) : null
      const code = typeof details?.code === 'string' ? details.code : ''
      const message = error instanceof Error ? error.message : String(error)
      if (action === 'start' && code) return presentationStartError(tWork, code, message)
      if (action === 'cancel' && code === 'JOB_NOT_FOUND') {
        return tChat('actionErrors.jobNotFound')
      }
      /* Keep Core's complete cause visible when it has no existing locale mapping. */
      return message
    },
    [tChat, tWork]
  )

  useEffect(() => {
    choiceAssetRef.current = null
    choiceThreadRef.current = null
    setTranscriptChoice(null)
  }, [threadId])

  const conversationJobs = useQuery({
    queryKey: audioPresentationQueryKeys.conversation(tenantScopeId, threadId),
    queryFn: async () => (await audioPresentationsApi.listForConversation(threadId)).jobs,
    enabled: Boolean(threadId),
    staleTime: 0,
    refetchInterval: (query: { state: { data?: AudioPresentationJob[] } }) =>
      (query.state.data ?? []).some((job) => !isAudioPresentationJobFinished(job))
        ? AUDIO_PRESENTATION_POLL_MS
        : (false as const),
    refetchIntervalInBackground: false,
  })
  const selection = useMemo(
    () => selectAudioPresentationJobs([conversationJobs.data ?? []]),
    [conversationJobs.data]
  )

  const reread = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: audioPresentationQueryKeys.conversation(tenantScopeId, threadId),
      exact: true,
    })
    for (const assetId of assetIds) {
      void queryClient.invalidateQueries({
        queryKey: audioPresentationQueryKeys.asset(tenantScopeId, assetId),
        exact: true,
      })
    }
  }, [assetIds, queryClient, tenantScopeId, threadId])

  /* A job SARA started during a turn exists only after the recording was first read. */
  const refreshOwner = `${tenantScopeId ?? ''}:${threadId}`
  const lastRefreshKeyRef = useRef({ owner: refreshOwner, key: refreshKey })
  useEffect(() => {
    const previous = lastRefreshKeyRef.current
    lastRefreshKeyRef.current = { owner: refreshOwner, key: refreshKey }
    // Each conversation query reads on entry already. Hydrating its first message snapshot is
    // not a new job event; subsequent transcript/stream changes still invalidate as before.
    if (previous.owner !== refreshOwner || !previous.key || !refreshKey ||
        previous.key === refreshKey) return
    reread()
  }, [refreshOwner, refreshKey, reread])

  /* The card and the transcript line appear without a reload: re-read the conversation when a job
     this tab saw running reaches a final state. */
  const seenRunningRef = useRef(new Set<string>())
  useEffect(() => {
    if (!threadId) return undefined
    const finishedNow: string[] = []
    for (const job of selection.jobs) {
      if (!isAudioPresentationJobFinished(job)) seenRunningRef.current.add(job.job_id)
      else if (seenRunningRef.current.delete(job.job_id)) finishedNow.push(job.job_id)
    }
    if (finishedNow.length === 0) return undefined
    const messagesKey = chatScreenQueryKeys.messages(threadId)
    void queryClient.invalidateQueries({ queryKey: messagesKey, exact: true })
    const followUp = window.setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: messagesKey, exact: true })
    }, CARD_FOLLOW_UP_MS)
    return () => window.clearTimeout(followUp)
  }, [queryClient, selection, threadId])

  /* The member-readable template list (`GET /api/audio-presentations/templates`): the settings
     routes answer 403 to a member, and a member starts presentations too. */
  const templateChoices = useAudioPresentationTemplateChoices(
    assetIds.length > 0 || hasPresentationCard || selection.jobs.length > 0
  )
  const templateName = useCallback(
    (key: string) =>
      templateChoices?.templates.find((template) => template.key === key)?.name ?? null,
    [templateChoices]
  )

  const start = useCallback(
    (assetId: string, template?: string, outputs?: Array<'pptx' | 'pdf'>, transcript?: 'reuse' | 'fresh') => {
      if (!threadId) return
      const requestedAt = new Date().toISOString()
      setPendingId(assetId)
      setActionError(null)
      setTranscriptChoice(null)
      audioPresentationsApi
        .start({
          asset_id: assetId,
          ...(transcript ? { transcript } : {}),
          ...(template ? { template } : {}),
          ...(outputs ? { outputs } : {}),
          origin: { kind: 'chat', conversation_id: threadId },
        })
        .then((result) => {
          if (result.status === 'needs_choice') {
            choiceAssetRef.current = assetId
            choiceThreadRef.current = threadId
            setTranscriptChoice({ template, outputs, result, requestedAt })
            return
          }
          /* Shown at once; the next poll confirms it. */
          queryClient.setQueryData(
            audioPresentationQueryKeys.conversation(tenantScopeId, threadId),
            (jobs: AudioPresentationJob[] = []) => [
              result.job,
              ...jobs.filter((job) => job.job_id !== result.job.job_id),
            ]
          )
        })
        .catch((error: unknown) => {
          setActionError({
            id: assetId,
            message: actionErrorMessage(error, 'start'),
          })
        })
        .finally(() => {
          setPendingId((current) => (current === assetId ? null : current))
          reread()
        })
    },
    [actionErrorMessage, queryClient, reread, tenantScopeId, threadId]
  )

  const chooseTranscript = useCallback(
    (choice: 'reuse' | 'fresh') => {
      const assetId = choiceAssetRef.current
      const request = transcriptChoice
      if (!assetId || !request || choiceThreadRef.current !== threadId) return
      start(assetId, request.template, request.outputs, choice)
    },
    [start, threadId, transcriptChoice]
  )

  const cancel = useCallback(
    (jobId: string) => {
      setPendingId(jobId)
      setActionError(null)
      audioPresentationsApi
        .cancel(jobId)
        .catch((error: unknown) => {
          setActionError({
            id: jobId,
            message: actionErrorMessage(error, 'cancel'),
          })
        })
        .finally(() => {
          setPendingId((current) => (current === jobId ? null : current))
          reread()
        })
    },
    [actionErrorMessage, reread]
  )

  return useMemo(
    () => ({
      ...selection,
      templateName,
      templateChoices,
      canOpenProcessSettings,
      start,
      transcriptChoice,
      chooseTranscript,
      cancel,
      pendingId,
      actionError,
    }),
    [
      actionError,
      canOpenProcessSettings,
      cancel,
      chooseTranscript,
      pendingId,
      selection,
      start,
      transcriptChoice,
      templateChoices,
      templateName,
    ]
  )
}
