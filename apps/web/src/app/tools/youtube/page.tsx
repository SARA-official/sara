'use client'
import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { authFetch } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { downloadArtifactOutput } from '@/features/artifacts/data/artifact-outputs'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Checkbox,
  CodeBlock,
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTrigger,
  Field,
  Input,
  ListRow,
  PageHeader,
  PanelCard,
  SectionHeading,
  Skeleton,
  Textarea,
} from '@/design-system'
import styles from './page.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'
type Item = {
  index: number
  video_id: string
  status: string
  source_ref: string | null
  error: {
    code: string
    message: string
  } | null
  cache_hit: boolean
}
type Run = {
  id: string
  status: string
  planner_status: string | null
  resume_at: string | null
  requested_count: number
  imported_count: number
  failed_count: number
  items: Item[]
  has_more: boolean
  next_offset: number
  artifacts: Array<{
    artifact_ref: string
    revision_ref: string
  }>
}
type Candidate = {
  index: number
  title: string
  description: string
  definition_of_done: string | null
}
const outputs = [
  'summary',
  'details',
  'list',
  'checklist',
  'task_candidates',
  'comparison',
] as const
const labels: Record<string, string> = {
  summary: 'Zusammenfassung',
  details: 'Details',
  list: 'Liste',
  checklist: 'Checkliste',
  task_candidates: 'Aufgabenvorschläge',
  comparison: 'Vergleich',
}
const statusKeys: Record<string, string> = {
  pending: 'pending',
  queued: 'queued',
  running: 'running',
  importing: 'importing',
  imported: 'imported',
  complete: 'completed',
  completed: 'completed',
  partial: 'partial',
  failed: 'failed',
  cancelled: 'cancelled',
}
const statusTones: Record<string, 'info' | 'success' | 'warning' | 'danger'> = {
  running: 'info',
  importing: 'info',
  imported: 'success',
  complete: 'success',
  completed: 'success',
  partial: 'warning',
  failed: 'danger',
}
async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await authFetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    cache: 'no-store',
    headers: { ...init.headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
  })
  const data = await response.json()
  if (!response.ok)
    throw new Error(data.error?.message ?? `Anfrage fehlgeschlagen (${response.status})`)
  return data as T
}
async function download(path: string, name: string) {
  const response = await authFetch(`${getApiBaseUrl()}${path}`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`Download fehlgeschlagen (${response.status})`)
  const url = URL.createObjectURL(await response.blob()),
    a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export default function YouTubeIntelligencePage() {
  const tStatus = useTranslations('status')
  const tErrors = useTranslations('errors')
  function statusLabel(value: string) {
    const key = statusKeys[value.toLowerCase()]
    return key ? tStatus(key) : tStatus('unknown', { status: value })
  }
  const [urls, setUrls] = useState(''),
    [question, setQuestion] = useState(
      'Fasse die Videos auf Deutsch zusammen und erstelle die ausgewählten Ergebnisse mit Quellenbezug.'
    )
  const [chosen, setChosen] = useState<string[]>([
      'summary',
      'details',
      'list',
      'checklist',
      'task_candidates',
    ]),
    [documents, setDocuments] = useState(false)
  const [runId, setRunId] = useState<string | null>(null),
    [run, setRun] = useState<Run | null>(null),
    [history, setHistory] = useState<any[]>([]),
    [historyOffset, setHistoryOffset] = useState<number | null>(0)
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [report, setReport] = useState(''),
    [reportCursor, setReportCursor] = useState<string | null>(null)
  const [source, setSource] = useState<any>(null),
    [sourceCursor, setSourceCursor] = useState<string | null>(null),
    [sourceRef, setSourceRef] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<Candidate[]>([]),
    [candidateOffset, setCandidateOffset] = useState<number | null>(0),
    [candidatesFinal, setCandidatesFinal] = useState(false),
    [selected, setSelected] = useState<number[]>([])
  const [hatId, setHatId] = useState(''),
    [initiativeId, setInitiativeId] = useState(''),
    [taskResults, setTaskResults] = useState<any>(null)
  const [settings, setSettings] = useState<any>(null),
    [settingsText, setSettingsText] = useState(''),
    [artifactViews, setArtifactViews] = useState<any[]>([])
  const confirmButton = useRef<HTMLButtonElement>(null)
  async function action(fn: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Aktion fehlgeschlagen.')
    } finally {
      setBusy(false)
    }
  }
  function selectRun(id: string) {
    setRunId(id)
    setRun(null)
    setReport('')
    setReportCursor(null)
    setSource(null)
    setCandidates([])
    setSelected([])
    setCandidateOffset(0)
    setTaskResults(null)
    setArtifactViews([])
    window.history.replaceState(null, '', `/tools/youtube?run=${encodeURIComponent(id)}`)
  }
  async function loadHistory(offset = 0) {
    const data = await api('/api/youtube/runs?offset=' + offset)
    setHistory((old) => (offset ? [...old, ...data.runs] : data.runs))
    setHistoryOffset(data.has_more ? data.next_offset : null)
  }
  async function loadSettings() {
    const data = await api('/api/youtube/settings')
    setSettings(data)
    setSettingsText(JSON.stringify(data.effective, null, 2))
  }
  useEffect(() => {
    const id = new URL(window.location.href).searchParams.get('run')
    if (id) setRunId(id)
    void action(async () => {
      await Promise.all([loadHistory(), loadSettings()])
    })
  }, [])
  useEffect(() => {
    if (!runId) return
    let stopped = false,
      timeout: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      try {
        const data = await api<Run>(`/api/youtube/runs/${runId}`)
        if (stopped) return
        setRun(data)
        if (!['complete', 'partial', 'failed', 'cancelled'].includes(data.status))
          timeout = setTimeout(poll, 3000)
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : 'Status nicht erreichbar.')
      }
    }
    void poll()
    return () => {
      stopped = true
      if (timeout) clearTimeout(timeout)
    }
  }, [runId])
  async function loadReport(append = false) {
    if (!runId) return
    const data = await api(
      `/api/youtube/runs/${runId}/result${append && reportCursor ? '?cursor=' + encodeURIComponent(reportCursor) : ''}`
    )
    setReport((old) => (append ? old + data.text : data.text))
    setReportCursor(data.read_cursor)
  }
  async function loadSource(ref: string, append = false) {
    const id = ref.replace('youtube_source:', '')
    const data = await api(
      `/api/youtube/sources/${id}${append && sourceCursor ? '?cursor=' + encodeURIComponent(sourceCursor) : ''}`
    )
    setSource((old: any) =>
      append && old ? { ...data, segments: [...old.segments, ...data.segments] } : data
    )
    setSourceRef(ref)
    setSourceCursor(data.read_cursor)
  }
  async function loadCandidates(offset = 0) {
    if (!runId) return
    const data = await api(`/api/youtube/runs/${runId}/candidates?offset=${offset}`)
    setCandidates((old) => (offset ? [...old, ...data.candidates] : data.candidates))
    setCandidatesFinal(data.final)
    setCandidateOffset(data.has_more ? data.next_offset : null)
  }
  async function loadArtifacts() {
    if (!run) return
    const views = []
    for (const ref of run.artifacts)
      views.push(await api(`/api/artifacts/${encodeURIComponent(ref.revision_ref)}`))
    setArtifactViews(views)
  }
  const runStatus = run?.status ?? ''
  const finished = ['complete', 'partial', 'failed', 'cancelled'].includes(runStatus)
  async function createTasks() {
    if (!run) return
    setTaskResults(
      await api(`/api/youtube/runs/${run.id}/tasks`, {
        method: 'POST',
        body: JSON.stringify({
          indices: selected,
          target: {
            ...(hatId ? { hat_id: hatId } : {}),
            ...(initiativeId ? { initiative_id: initiativeId } : {}),
          },
        }),
      })
    )
  }
  function statusBadge(value: string) {
    return (
      <Badge size="xs" tone={statusTones[value.toLowerCase()] ?? 'neutral'}>
        {statusLabel(value)}
      </Badge>
    )
  }
  return (
    <main className={styles.page}>
      <PageHeader
        title="YouTube-Analyse"
        description="Manuelle Untertitel → automatische Untertitel → freigegebener Audio-Fallback. Quellen bleiben vollständig und nachvollziehbar."
        actions={
          <nav className={styles.row} aria-label="Weitere Bereiche">
            <Button asChild variant="neutral" size="sm">
              <a href="/chat">SARA Chat</a>
            </Button>
            <Button asChild variant="neutral" size="sm">
              <a href="/automations">Prozesse</a>
            </Button>
          </nav>
        }
      />
      {error && <Alert tone="danger" icon="status.error" description={error} />}

      <PanelCard
        title="Neuer Auftrag"
        actions={
          settings ? (
            <Badge size="xs" icon={false}>
              Audio-Fallback: {settings.effective.audio_fallback ? 'EIN' : 'AUS'}
            </Badge>
          ) : (
            <span className={styles.badgeSkeleton}>
              <Skeleton size="xs" />
            </span>
          )
        }
      >
        <Field label="YouTube-Links oder Video-IDs, ein Eintrag pro Zeile">
          <Textarea rows={5} value={urls} onChange={(e) => setUrls(e.target.value)} />
        </Field>
        <Field label="Auftrag">
          <Textarea rows={3} value={question} onChange={(e) => setQuestion(e.target.value)} />
        </Field>
        <fieldset className={styles.choices}>
          <legend>Ergebnisse</legend>
          <div className={styles.choiceGrid}>
            {outputs.map((o) => (
              <label key={o} className={styles.option}>
                <Checkbox
                  checked={chosen.includes(o)}
                  onCheckedChange={(checked) =>
                    setChosen((old) =>
                      checked === true ? [...old, o] : old.filter((v) => v !== o)
                    )
                  }
                />
                <span>{labels[o]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className={styles.option}>
          <Checkbox
            checked={documents}
            onCheckedChange={(checked) => setDocuments(checked === true)}
          />
          <span>Zusätzlich Dokument als PDF und DOCX erstellen</span>
        </label>
        <p className={styles.note}>
          Keine feste Grenze von 10 Videos. YouTube-Abrufe laufen seriell; laufende Aufträge bleiben
          beim Schließen der Seite erhalten. Ohne ausgewählte Ergebnisse wird nur importiert.
        </p>
        <div className={styles.submitRow}>
          <Button
            loading={busy}
            disabled={!urls.trim()}
            onClick={() =>
              action(async () => {
                const data = await api('/api/youtube/runs', {
                  method: 'POST',
                  headers: { 'Idempotency-Key': crypto.randomUUID() },
                  body: JSON.stringify({
                    urls: urls
                      .split(/\n/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                    question,
                    outputs: chosen,
                    create_document: documents,
                  }),
                })
                selectRun(data.batch_id)
                await loadHistory()
              })
            }
          >
            Import und Analyse starten
          </Button>
        </div>
      </PanelCard>

      <PanelCard
        title="Aufträge"
        flush
        footer={
          historyOffset !== null ? (
            <Button
              variant="neutral"
              size="sm"
              disabled={busy}
              onClick={() => action(() => loadHistory(historyOffset))}
            >
              Weitere Aufträge
            </Button>
          ) : undefined
        }
      >
        {history.length > 0
          ? history.map((h, index) => (
              <ListRow
                key={h.id}
                selected={h.id === runId}
                divider={index === history.length - 1 ? 'none' : 'line'}
                title={`${formatDisplayStamp(null, h.created_at, undefined, { style: STAMP.full })} · ${h.video_count} Videos`}
                trailing={statusBadge(h.status)}
                onClick={() => selectRun(h.id)}
              />
            ))
          : undefined}
      </PanelCard>

      {run && (
        <PanelCard title={`Auftrag ${run.id}`} actions={statusBadge(run.status)}>
          <p className={styles.text}>
            Importiert: {run.imported_count}/{run.requested_count} · Fehlgeschlagen:{' '}
            {run.failed_count}
          </p>
          {run.planner_status === 'waiting_for_background' && (
            <p className={styles.note}>
              {run.resume_at
                ? `Fortsetzung geplant für ${formatDisplayStamp(null, run.resume_at, undefined, { style: STAMP.full })}.`
                : 'Endzeit der Wartephase derzeit nicht verfügbar.'}
            </p>
          )}
          <div className={styles.row}>
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.refresh"
              disabled={busy}
              onClick={() =>
                action(async () => {
                  setRun(await api(`/api/youtube/runs/${run.id}`))
                })
              }
            >
              Status aktualisieren
            </Button>
            {!finished && (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() =>
                  action(async () => {
                    await api(`/api/youtube/runs/${run.id}/cancel`, { method: 'POST' })
                    setRun({ ...run, status: 'cancelled' })
                  })
                }
              >
                Abbrechen
              </Button>
            )}
            {['partial', 'failed', 'cancelled'].includes(run.status) && (
              <Button
                variant="secondary"
                size="sm"
                leadingIcon="action.retry"
                disabled={busy}
                onClick={() =>
                  action(async () => {
                    const data = await api(`/api/youtube/runs/${run.id}/retry`, {
                      method: 'POST',
                      headers: { 'Idempotency-Key': crypto.randomUUID() },
                    })
                    selectRun(data.batch_id)
                    await loadHistory()
                  })
                }
              >
                Neue Wiederholung mit vorhandenen Quellen
              </Button>
            )}
          </div>

          <div className={styles.block}>
            <SectionHeading as="h3" title="Quellen" />
            <ul className={styles.sources}>
              {run.items.map((item) => (
                <li key={item.index} className={styles.source}>
                  <div className={styles.sourceHead}>
                    <a
                      className={styles.link}
                      target="_blank"
                      rel="noreferrer"
                      href={`https://www.youtube.com/watch?v=${item.video_id}`}
                    >
                      {item.video_id}
                    </a>
                    {statusBadge(item.status)}
                    {item.cache_hit ? (
                      <Badge size="xs" icon={false}>
                        Cache
                      </Badge>
                    ) : null}
                  </div>
                  {item.error && (
                    <>
                      <p className={styles.note}>
                        {item.error.code === 'EGRESS_UNAVAILABLE'
                          ? tErrors('YOUTUBE_EGRESS_UNAVAILABLE')
                          : tErrors('YOUTUBE_ITEM_FAILURE')}
                      </p>
                      <Accordion type="single" collapsible variant="plain">
                        <AccordionItem value="details">
                          <AccordionTrigger>
                            {tErrors('YOUTUBE_DIAGNOSTIC_DETAILS')}
                          </AccordionTrigger>
                          <AccordionContent>
                            <dl className={styles.diagnostics}>
                              <dt>{tErrors('YOUTUBE_ERROR_CODE')}</dt>
                              <dd>
                                <code>{item.error.code}</code>
                              </dd>
                              <dt>{tErrors('YOUTUBE_FULL_ERROR_MESSAGE')}</dt>
                              <dd>
                                <CodeBlock label={tErrors('YOUTUBE_FULL_ERROR_MESSAGE')} wrap>
                                  {item.error.message}
                                </CodeBlock>
                              </dd>
                            </dl>
                          </AccordionContent>
                        </AccordionItem>
                      </Accordion>
                    </>
                  )}
                  {item.source_ref && (
                    <div className={styles.row}>
                      <Button
                        variant="neutral"
                        size="sm"
                        disabled={busy}
                        onClick={() => action(() => loadSource(item.source_ref!))}
                      >
                        Originaltranskript anzeigen
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {run.has_more && (
              <div className={styles.row}>
                <Button
                  variant="neutral"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    action(async () => {
                      const next = await api<Run>(
                        `/api/youtube/runs/${run.id}?offset=${run.next_offset}`
                      )
                      setRun({ ...next, items: [...run.items, ...next.items] })
                    })
                  }
                >
                  Weitere Quellen
                </Button>
              </div>
            )}
          </div>

          <div className={styles.block}>
            <SectionHeading as="h3" title="Analyse" />
            <div className={styles.row}>
              <Button
                variant="neutral"
                size="sm"
                disabled={busy}
                onClick={() => action(() => loadReport())}
              >
                Ergebnis / Zwischenstand lesen
              </Button>
              <Button
                variant="neutral"
                size="sm"
                leadingIcon="action.download"
                disabled={busy}
                onClick={() =>
                  action(() =>
                    download(
                      `/api/youtube/runs/${run.id}/download?format=md`,
                      `youtube-${run.id}.md`
                    )
                  )
                }
              >
                Markdown
              </Button>
              <Button
                variant="neutral"
                size="sm"
                leadingIcon="action.download"
                disabled={busy}
                onClick={() =>
                  action(() =>
                    download(
                      `/api/youtube/runs/${run.id}/download?format=json`,
                      `youtube-${run.id}.json`
                    )
                  )
                }
              >
                JSON
              </Button>
            </div>
            {report && <div className={styles.report}>{report}</div>}
            {reportCursor && (
              <div className={styles.row}>
                <Button
                  variant="neutral"
                  size="sm"
                  disabled={busy}
                  onClick={() => action(() => loadReport(true))}
                >
                  Analyse weiterlesen – weitere Inhalte vorhanden
                </Button>
              </div>
            )}
          </div>

          <div className={styles.block}>
            <SectionHeading as="h3" title="Dokumente" />
            <div className={styles.row}>
              <Button
                variant="neutral"
                size="sm"
                disabled={busy}
                onClick={() => action(loadArtifacts)}
              >
                Exportstatus laden
              </Button>
            </div>
            {artifactViews.map((v, i) => (
              <div key={i} className={styles.row}>
                <span className={styles.text}>
                  {v.instance?.title ?? 'Dokument'}: {v.receipt?.state}
                </span>
                {v.receipt?.outputs?.map((o: any) => (
                  <Button
                    key={o.format}
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.download"
                    disabled={o.state !== 'ready' || busy}
                    onClick={() => action(() => downloadArtifactOutput(o.output_ref, o.format))}
                  >
                    {`${o.format.toUpperCase()} · ${o.state}`}
                  </Button>
                ))}
              </div>
            ))}
          </div>

          <div className={styles.block}>
            <SectionHeading as="h3" title="Aufgaben übernehmen" />
            <div className={styles.row}>
              <Button
                variant="neutral"
                size="sm"
                disabled={busy}
                onClick={() => action(() => loadCandidates())}
              >
                Vorschläge laden
              </Button>
            </div>
            {candidates.length > 0 && (
              <div className={styles.candidates}>
                {candidates.map((c) => (
                  <label key={c.index} className={styles.option}>
                    <Checkbox
                      checked={selected.includes(c.index)}
                      onCheckedChange={(checked) =>
                        setSelected((old) =>
                          checked === true ? [...old, c.index] : old.filter((i) => i !== c.index)
                        )
                      }
                    />
                    <span className={styles.candidate}>
                      <span>{c.title}</span>
                      <span className={styles.note}>{c.description}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
            {candidateOffset !== null && candidates.length > 0 && (
              <div className={styles.row}>
                <Button
                  variant="neutral"
                  size="sm"
                  disabled={busy}
                  onClick={() => action(() => loadCandidates(candidateOffset))}
                >
                  Weitere Vorschläge
                </Button>
              </div>
            )}
            <div className={styles.fields}>
              <Field label="Hat-ID (optional)">
                <Input value={hatId} onChange={(e) => setHatId(e.target.value)} />
              </Field>
              <Field label="Initiative-ID (optional)">
                <Input value={initiativeId} onChange={(e) => setInitiativeId(e.target.value)} />
              </Field>
            </div>
            <div className={styles.row}>
              <Dialog>
                <DialogTrigger asChild>
                  <Button
                    variant="secondary"
                    disabled={busy || !selected.length || !candidatesFinal}
                  >
                    Ausgewählte Aufgaben anlegen
                  </Button>
                </DialogTrigger>
                {/* Keys as in the browser's own question before: Enter confirms, Escape cancels. */}
                <DialogContent
                  title="Ausgewählte Aufgaben anlegen"
                  description={`${selected.length} ausgewählte Aufgabenvorschläge über SARA anlegen?`}
                  closeLabel="Abbrechen"
                  onOpenAutoFocus={(event) => {
                    event.preventDefault()
                    confirmButton.current?.focus()
                  }}
                >
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="ghost">Abbrechen</Button>
                    </DialogClose>
                    <DialogClose asChild>
                      <Button ref={confirmButton} onClick={() => void action(createTasks)}>
                        Ausgewählte Aufgaben anlegen
                      </Button>
                    </DialogClose>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </div>
            {taskResults && (
              <CodeBlock label="Aufgaben übernehmen" maxHeight="md" wrap>
                {JSON.stringify(taskResults, null, 2)}
              </CodeBlock>
            )}
          </div>
        </PanelCard>
      )}

      {source && (
        <PanelCard title="Originaltranskript">
          <p className={styles.note}>
            {source.video_id} · {source.kind} · {source.language ?? 'Sprache unbekannt'} · Abruf
            vollständig: {source.acquisition_complete ? 'Ja' : 'Nein'}
          </p>
          {source.limitations?.map((x: string, i: number) => (
            <p key={i} className={styles.note}>
              {x}
            </p>
          ))}
          {source.segments.map((s: any, i: number) => (
            <p key={`${s.id}-${i}`} className={styles.text}>
              <strong>
                {s.start_ms === null ? 'Ohne Zeitmarke' : `${(s.start_ms / 1000).toFixed(1)} s`} ·{' '}
                {s.id}
              </strong>
              <br />
              {s.text}
            </p>
          ))}
          {sourceCursor && sourceRef && (
            <div className={styles.row}>
              <Button
                variant="neutral"
                size="sm"
                disabled={busy}
                onClick={() => action(() => loadSource(sourceRef, true))}
              >
                Transkript weiterlesen – weitere Segmente vorhanden
              </Button>
            </div>
          )}
        </PanelCard>
      )}

      {settings && (
        <Accordion type="single" collapsible variant="card">
          <AccordionItem value="settings">
            <AccordionTrigger>Einstellungen und Defaults</AccordionTrigger>
            <AccordionContent>
              <div className={styles.settings}>
                <p className={styles.note}>
                  Plattform-Modul: {settings.module_enabled ? 'aktiviert' : 'deaktiviert'}.
                  Zusätzlich muss der Workspace-Rollout für die Capability freigegeben sein.
                </p>
                <p className={styles.note}>
                  Intervalle sind Zufallsbereiche in Sekunden. Cache-Lesezugriffe warten nicht.
                  Audio-Fallback ist separat freizugeben.
                </p>
                <Textarea
                  aria-label="YouTube Workspace-Einstellungen als JSON"
                  rows={18}
                  spellCheck={false}
                  readOnly={!settings.editable}
                  value={settingsText}
                  onChange={(e) => setSettingsText(e.target.value)}
                />
                <div className={styles.row}>
                  <Button
                    size="sm"
                    disabled={busy || !settings.editable}
                    onClick={() =>
                      action(async () => {
                        await api('/api/youtube/settings', {
                          method: 'PATCH',
                          body: JSON.stringify({
                            expected_revision: settings.revision,
                            patch: JSON.parse(settingsText),
                          }),
                        })
                        await loadSettings()
                      })
                    }
                  >
                    Einstellungen speichern
                  </Button>
                  <Button
                    variant="neutral"
                    size="sm"
                    disabled={busy}
                    onClick={() => action(loadSettings)}
                  >
                    Neu laden
                  </Button>
                </div>
                <CodeBlock label="Defaults" wrap>
                  {JSON.stringify(settings.defaults, null, 2)}
                </CodeBlock>
              </div>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      )}
    </main>
  )
}
