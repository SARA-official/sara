'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTrigger,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogTrigger,
  EmptyState,
  Skeleton,
  useToast,
} from '@/design-system'
import { request, type Result, type RunStatus } from './api'
import ui from './playground.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export type HistoryEntry = {
  id: string
  status: 'completed' | 'failed'
  createdAt: number | string | null
  prompt: string
  scenario: string
  execution: string
  productChatReference?: boolean
}

type HistoryPage = {
  runs: HistoryEntry[]
  nextCursor: string | null
}

type Detail = {
  entry: HistoryEntry
  run?: RunStatus
  error?: boolean
}

type HistoryProps = {
  locale: string
  revision: number
  scenarioName: (scenario: string) => string
  executionName: (execution: string, productChatReference?: boolean) => string
  onDelete: (runId: string) => void
  onReplay: (entry: HistoryEntry, run: RunStatus) => Promise<RunStatus>
  replayDisabled: boolean
  renderResult: (result: Result, requested?: Record<string, unknown>) => ReactNode
}

const messages = {
  en: {
    title: 'Run history',
    description:
      'Runs stay in your history until you delete them. Open a result or replay its prompt.',
    close: 'Close history',
    emptyTitle: 'No saved runs',
    emptyDescription: 'Completed and failed runs appear here.',
    loading: 'Loading run history',
    failure: 'Run history is unavailable',
    detailFailure: 'Saved run is unavailable',
    tryAgain: 'Try again',
    more: 'Show older runs',
    open: 'Open result',
    back: 'Back to history',
    replay: 'Replay run',
    replayProgram: 'Run program again',
    comparePrograms: 'Old versus new',
    oldProgram: 'Saved program on current data',
    newProgram: 'New program on current data',
    sameResult: 'Results match',
    differentResult: 'Results differ',
    programFailure: 'Program action failed',
    delete: 'Delete run',
    deleteTitle: 'Delete this run?',
    deleteVerb: 'Remove this run from your history.',
    deleteConsequence: 'Its saved result will be removed permanently.',
    cancel: 'Cancel',
    deleted: 'Run deleted',
    deleteFailure: 'Could not delete the run',
    replayFailure: 'Could not replay the run',
    completed: 'Completed',
    failed: 'Failed',
  },
  de: {
    title: 'Laufhistorie',
    description:
      'Läufe bleiben bis zum Löschen in deiner Historie. Öffne ein Ergebnis oder wiederhole den Prompt.',
    close: 'Historie schließen',
    emptyTitle: 'Keine gespeicherten Läufe',
    emptyDescription: 'Abgeschlossene und fehlgeschlagene Läufe erscheinen hier.',
    loading: 'Laufhistorie wird geladen',
    failure: 'Die Laufhistorie ist nicht verfügbar',
    detailFailure: 'Der gespeicherte Lauf ist nicht verfügbar',
    tryAgain: 'Erneut versuchen',
    more: 'Ältere Läufe anzeigen',
    open: 'Ergebnis öffnen',
    back: 'Zurück zur Historie',
    replay: 'Lauf wiederholen',
    replayProgram: 'Programm erneut ausführen',
    comparePrograms: 'Alt gegen neu',
    oldProgram: 'Gespeichertes Programm mit aktuellen Daten',
    newProgram: 'Neues Programm mit aktuellen Daten',
    sameResult: 'Ergebnisse stimmen überein',
    differentResult: 'Ergebnisse unterscheiden sich',
    programFailure: 'Programmaktion fehlgeschlagen',
    delete: 'Lauf löschen',
    deleteTitle: 'Diesen Lauf löschen?',
    deleteVerb: 'Diesen Lauf aus deiner Historie entfernen.',
    deleteConsequence: 'Das gespeicherte Ergebnis wird dauerhaft gelöscht.',
    cancel: 'Abbrechen',
    deleted: 'Lauf gelöscht',
    deleteFailure: 'Der Lauf konnte nicht gelöscht werden',
    replayFailure: 'Der Lauf konnte nicht wiederholt werden',
    completed: 'Abgeschlossen',
    failed: 'Fehlgeschlagen',
  },
} as const

const historyPath = (id: string) => `/api/admin/playground/runs/${encodeURIComponent(id)}`

export function RunHistory({
  locale,
  revision,
  scenarioName,
  executionName,
  onDelete,
  onReplay,
  replayDisabled,
  renderResult,
}: HistoryProps) {
  const t = locale.startsWith('de') ? messages.de : messages.en
  const { toast } = useToast()
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<HistoryPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [pageError, setPageError] = useState(false)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [confirming, setConfirming] = useState<HistoryEntry | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [replaying, setReplaying] = useState(false)
  const [comparison, setComparison] = useState<{ old: RunStatus; fresh: RunStatus } | null>(null)
  const listRequest = useRef<AbortController | null>(null)
  const detailRequest = useRef<AbortController | null>(null)

  const loadPage = useCallback(
    async (cursor: string | null = null) => {
      listRequest.current?.abort()
      const controller = new AbortController()
      listRequest.current = controller
      setLoading(true)
      setPageError(false)
      const query = new URLSearchParams({ limit: '20' })
      if (cursor) query.set('cursor', cursor)
      try {
        const next = await request<HistoryPage>(`/api/admin/playground/history?${query}`, locale, {
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        setPage((previous) => {
          if (!cursor || !previous) return next
          const visible = new Set(previous.runs.map((entry) => entry.id))
          return {
            ...next,
            runs: [...previous.runs, ...next.runs.filter((entry) => !visible.has(entry.id))],
          }
        })
      } catch {
        if (!controller.signal.aborted) setPageError(true)
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    },
    [locale]
  )

  useEffect(() => {
    void loadPage()
    return () => listRequest.current?.abort()
  }, [loadPage, revision])

  useEffect(() => () => detailRequest.current?.abort(), [])

  const showDetail = async (entry: HistoryEntry) => {
    detailRequest.current?.abort()
    const controller = new AbortController()
    detailRequest.current = controller
    setComparison(null)
    setDetail({ entry })
    try {
      const run = await request<RunStatus>(historyPath(entry.id), locale, {
        signal: controller.signal,
      })
      if (!controller.signal.aborted) setDetail({ entry, run })
    } catch {
      if (!controller.signal.aborted) setDetail({ entry, error: true })
    }
  }

  const closeDetail = () => {
    detailRequest.current?.abort()
    setDetail(null)
    setComparison(null)
  }

  const deleteRun = async () => {
    if (!confirming || deleting) return
    const deletedId = confirming.id
    setDeleting(true)
    try {
      await request<void>(historyPath(deletedId), locale, { method: 'DELETE' })
      setConfirming(null)
      if (detail?.entry.id === deletedId) closeDetail()
      setPage(
        (previous) =>
          previous && {
            ...previous,
            runs: previous.runs.filter((entry) => entry.id !== deletedId),
          }
      )
      onDelete(deletedId)
      toast.success({ title: t.deleted })
    } catch {
      toast.error({ title: t.deleteFailure })
    } finally {
      setDeleting(false)
    }
  }

  const replayRun = async () => {
    if (!detail?.run || replaying || replayDisabled) return
    const { entry, run } = detail
    setReplaying(true)
    try {
      const replayed = await onReplay(entry, run)
      const { status } = replayed
      if (status !== 'completed' && status !== 'failed') {
        toast.error({ title: t.replayFailure })
        return
      }
      setDetail((current) =>
        current?.entry.id === entry.id
          ? {
              entry: {
                ...entry,
                id: replayed.id,
                status,
                createdAt: replayed.createdAt ?? Date.now(),
              },
              run: replayed,
            }
          : current
      )
    } catch {
      toast.error({ title: t.replayFailure })
    } finally {
      setReplaying(false)
    }
  }

  const runProgram = async (id: string, mode: 'saved' | 'new') => {
    let run = await request<RunStatus>(`${historyPath(id)}/program`, locale, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
    })
    while (run.status === 'queued' || run.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      run = await request<RunStatus>(historyPath(run.id), locale)
    }
    if (run.status !== 'completed' || !run.result) throw new Error(run.error ?? 'Program run failed')
    return run
  }

  const programAction = async (compare: boolean) => {
    if (!detail?.run || replaying || replayDisabled) return
    const entry = detail.entry
    setReplaying(true)
    setComparison(null)
    try {
      const old = await runProgram(entry.id, 'saved')
      if (compare) {
        const fresh = await runProgram(entry.id, 'new')
        setComparison({ old, fresh })
      } else {
        setDetail({ entry: { ...entry, id: old.id, status: old.status as 'completed' | 'failed', createdAt: old.createdAt ?? null }, run: old })
      }
      void loadPage()
    } catch {
      toast.error({ title: t.programFailure })
    } finally {
      setReplaying(false)
    }
  }

  const markedAnswer = (answer: string, other: string) => {
    const lines = answer.split('\n')
    const otherLines = other.split('\n')
    return <p className={ui.preText}>{lines.map((line, index) => (
      <span key={index}>{line === otherLines[index] ? line : <mark>{line || ' '}</mark>}{index < lines.length - 1 ? '\n' : ''}</span>
    ))}</p>
  }

  const canRunProgram = (detail?.run as (RunStatus & { programReplayAvailable?: boolean }) | undefined)?.programReplayAvailable === true

  function describeEntry(entry: HistoryEntry) {
    const date = entry.createdAt === null ? null : new Date(entry.createdAt)
    const timestamp =
      date && Number.isFinite(date.valueOf())
        ? formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true })
        : undefined
    return [
      timestamp,
      scenarioName(entry.scenario),
      executionName(entry.execution, entry.productChatReference),
    ]
      .filter(Boolean)
      .join(' · ')
  }

  const loadingState = (
    <div aria-busy="true" aria-label={t.loading} role="status" className={ui.stack}>
      <Skeleton size="lg" />
      <Skeleton size="lg" />
    </div>
  )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) void loadPage()
        else closeDetail()
      }}
    >
      <DialogTrigger asChild>
        <Button variant="neutral" size="sm">{t.title}</Button>
      </DialogTrigger>
      <DialogContent title={t.title} description={t.description} closeLabel={t.close}>
        {detail ? (
          <div className={ui.stack}>
            <div className={ui.row}>
              <Button variant="ghost" onClick={closeDetail}>
                {t.back}
              </Button>
              {detail.run && (
                <Button
                  variant="neutral"
                  onClick={() => void replayRun()}
                  disabled={replayDisabled}
                  loading={replaying}
                >
                  {t.replay}
                </Button>
              )}
            </div>
            {canRunProgram && (
              <div className={ui.row}>
                <Button variant="neutral" disabled={replayDisabled || replaying} onClick={() => void programAction(false)}>{t.replayProgram}</Button>
                <Button variant="neutral" disabled={replayDisabled || replaying} onClick={() => void programAction(true)}>{t.comparePrograms}</Button>
              </div>
            )}
            {comparison && (
              <div className={ui.stack}>
                <Badge tone={comparison.old.result?.answer === comparison.fresh.result?.answer ? 'success' : 'warning'}>
                  {comparison.old.result?.answer === comparison.fresh.result?.answer ? t.sameResult : t.differentResult}
                </Badge>
                <div className={ui.pair}>
                  <Card><p className={ui.strong}>{t.oldProgram}</p>{markedAnswer(comparison.old.result?.answer ?? '', comparison.fresh.result?.answer ?? '')}</Card>
                  <Card><p className={ui.strong}>{t.newProgram}</p>{markedAnswer(comparison.fresh.result?.answer ?? '', comparison.old.result?.answer ?? '')}</Card>
                </div>
              </div>
            )}
            <p className={ui.preStrong}>{detail.entry.prompt}</p>
            <p className={ui.muted}>{describeEntry(detail.entry)}</p>
            {detail.run?.result ? (
              renderResult(detail.run.result, detail.run.input)
            ) : detail.run || detail.error ? (
              <EmptyState
                state="failure"
                title={t.detailFailure}
                description={detail.run?.error ?? ''}
                errorCode="PLAYGROUND_RUN_UNAVAILABLE"
                action={
                  detail.error && (
                    <Button variant="neutral" onClick={() => void showDetail(detail.entry)}>
                      {t.tryAgain}
                    </Button>
                  )
                }
              />
            ) : (
              loadingState
            )}
          </div>
        ) : (
          <div aria-busy={loading} className={ui.stack}>
            {pageError && (
              <EmptyState
                state="failure"
                title={t.failure}
                description=""
                errorCode="PLAYGROUND_HISTORY_UNAVAILABLE"
                action={
                  <Button variant="neutral" onClick={() => void loadPage()}>
                    {t.tryAgain}
                  </Button>
                }
              />
            )}
            {page === null && !pageError && loadingState}
            {page?.runs.length === 0 && !loading && !pageError && (
              <EmptyState state="empty" title={t.emptyTitle} description={t.emptyDescription} />
            )}
            {!!page?.runs.length && (
              <ul className={ui.stack}>
                {page.runs.map((entry) => (
                  <li key={entry.id}>
                    <Card>
                      <p className={ui.truncateStrong}>{entry.prompt}</p>
                      <p className={ui.help}>{describeEntry(entry)}</p>
                      <div className={ui.rowAfter}>
                        <Badge tone={entry.status === 'completed' ? 'success' : 'warning'}>
                          {t[entry.status]}
                        </Badge>
                        <Button variant="neutral" onClick={() => void showDetail(entry)}>
                          {t.open}
                        </Button>
                        <AlertDialog
                          open={confirming?.id === entry.id}
                          onOpenChange={(next) => {
                            if (!deleting) setConfirming(next ? entry : null)
                          }}
                        >
                          <AlertDialogTrigger asChild>
                            <Button variant="ghost">{t.delete}</Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent
                            title={t.deleteTitle}
                            verb={t.deleteVerb}
                            target={
                              <span className={ui.truncate}>
                                {describeEntry(entry)} · {entry.prompt}
                              </span>
                            }
                            consequence={t.deleteConsequence}
                            cancelLabel={t.cancel}
                            confirmLabel={t.delete}
                            confirmDisabled={deleting}
                            onConfirm={(event) => {
                              event.preventDefault()
                              void deleteRun()
                            }}
                          />
                        </AlertDialog>
                      </div>
                    </Card>
                  </li>
                ))}
              </ul>
            )}
            {page?.nextCursor && (
              <Button
                variant="neutral"
                loading={loading}
                onClick={() => void loadPage(page.nextCursor)}
              >
                {t.more}
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
