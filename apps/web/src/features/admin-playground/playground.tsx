'use client'

import { useEffect, useRef, useState } from 'react'
import { useFormatter, useLocale, useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
  Input,
  Skeleton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  Tabs, TabsList, TabsTrigger, TabsContent,
} from '@/design-system'
import { request, type Result, type RunStatus } from './api'
import { RunHistory, type HistoryEntry } from './run-history'
import { Leaderboard } from './leaderboard'
import { AdminPage } from '@/components/admin/AdminPage'
import ui from './playground.module.css'

type Discovery = 'catalog' | 'search' | 'programmable' | 'broker'
type Execution = 'chat' | 'auto' | 'direct' | 'code' | 'delegate' | 'workflow' | 'structured' | 'collective-read'
type CodeRuntime = 'legacy' | 'javascript'
type Routing = 'main' | 'jev' | 'manual' | 'measured'
type Verification = 'none' | 'deterministic' | 'jev' | 'independent'
type Options = {
  discovery: Discovery
  execution: Execution
  codeRuntime?: CodeRuntime
  routing: Routing
  verification: Verification
  jevInProgram: boolean
  repair: boolean
  reuse: boolean
  repl: boolean
  outputFormat: 'json' | 'schema' | 'prompt'
  fairMode?: 'native-pages' | 'native-batch' | 'javascript' | 'javascript-sdk' | 'workflow' | 'auto-jev' | 'collective-read'
}
type Column = Options & { id: string; name: string; template?: string }
type Measurement = { passed: number | null; of: number | null; series: string | null }
type Recommendations = Record<
  'direct' | 'code',
  Measurement & { fairMode: NonNullable<Options['fairMode']> | null }
>
type Preset = Partial<Options> & {
  key?: string
  name: string
  description?: string
  measured?: Measurement
  fixtureIds?: string[]
}
type LabDomain = 'tasks' | 'projects' | 'contacts' | 'notes' | 'mail' | 'calendar'
type SeriesResults = {
  status?: 'interim' | 'running' | 'completed'
  series: string
  knownRuns: number
  plannedPerMode: number
  rows: {
    fairMode: NonNullable<Options['fairMode']>
    passed: number
    of: number
    strictScope: number
    elapsedMs: number
    tokens: number
    estimatedUsd: number
    pages: number
    rows: number
    dbWire: number
    dbTotal: number
  }[]
}
type Fixture = {
  id: string
  label: string
  description?: string
  prompt: string
  scenario?: string
  productChatReference?: boolean
  recommended?: Recommendations
}
type Scenario = { id: string; label: string; description?: string }
type Configuration = {
  defaultScenario?: string
  controlledHelp?: string
  fixtures: Fixture[]
  scenarios?: Scenario[]
  defaults: Partial<Options>
  defaultColumns?: Preset[]
  presets?: Preset[]
  freeRecommended?: Recommendations
  labDomains?: {
    available: LabDomain[]
    unavailable: LabDomain[]
    fixedFixtureId: string
    fixedFixtureDomains: LabDomain[]
  }
  seriesResults?: SeriesResults
}
type Row = {
  id: string
  prompt: string
  fixtureId?: string
  scenario?: string
  templates?: Record<string, string | Options>
}
type Cell = {
  loading?: boolean
  error?: string
  result?: Result
  runId?: string
  requested: Record<string, unknown>
}

const messages = {
  en: {
    title: 'Chat & Tools Playground',
    intro:
      'Compare architecture options with your own prompts. Each cell runs separately and can make provider calls.',
    loading: 'Loading configuration…',
    loadError: 'Configuration could not be loaded.',
    retry: 'Try again',
    column: 'Column',
    remove: 'Remove',
    discovery: 'Discovery',
    execution: 'Execution',
    codeRuntime: 'Code runtime',
    legacyRuntime: 'Playground interpreter',
    javaScriptRuntime: 'JavaScript (QuickJS)',
    routing: 'Routing',
    verification: 'Verification',
    jevInProgram: 'JEV in program',
    repair: 'Repair',
    reuse: 'Reuse',
    repl: 'REPL',
    prompts: 'Prompts',
    addPrompt: 'Add prompt',
    prompt: 'Prompt',
    fixture: 'Example prompt',
    custom: 'Free prompt',
    scenario: 'Environment / scenario',
    defaultScenario: 'Your workspace (read-only)',
    fixtureHelp: 'Example prompts can be edited. Synthetic prompts use the synthetic workspace.',
    synthetic: 'Synthetic data',
    currentChat: 'Regular SARA Chat',
    legacyChat: 'Playground model protocol',
    currentChatHelp:
      'Runs the approved prompt in a private SARA conversation with your current Chat settings.',
    chatReferenceUnavailable:
      'Available for approved workspace fixtures with their original prompts.',
    runAll: 'Compare all',
    run: 'Run',
    rerun: 'Run again',
    running: 'Running…',
    completed: 'Completed',
    runFailed: 'Failed',
    empty: 'Not run yet.',
    failed: 'Request failed',
    promptRequired: 'Enter a prompt.',
    answer: 'Answer',
    trace: 'Trace',
    requested: 'Requested',
    effective: 'Effective / provenance',
    submitted: 'Submitted prompt',
    coverage: 'Coverage',
    effects: 'Effects',
    elapsed: 'Elapsed',
    unavailable: 'Unavailable',
    none: 'None',
    measurements: 'Measurements',
    model: 'Model',
    modelCalls: 'Model calls',
    toolCalls: 'Tool calls',
    inputTokens: 'Input tokens',
    outputTokens: 'Output tokens',
    cost: 'Cost (USD)',
    attempts: 'Model attempts',
    evidence: 'Evidence',
    routingAdvice: 'Routing advice',
    removePrompt: 'Remove prompt',
    batchHelp: 'Runs start one at a time. Total time and cost depend on the number of comparisons.',
    options: 'Options',
    replay: 'Replay previous run',
    codeOnly:
      'JEV in program, reuse and REPL apply to Code and Delegate, or when Auto selects either. Repair also applies to programmable discovery and workflow.',
    measuredOnly: 'Measured routing is used only with Auto execution.',
    promptLimit: 'Maximum 12,000 characters.',
    program: 'Program',
    passed: 'Verified pass',
    unscored: 'Unscored',
    verificationFailed: 'Verification failed',
    unknownVerification: 'Other verification',
    estimatedCost: 'Estimated cost (USD)',
    diagnostics: 'Diagnostics',
    coverageUnknown: 'Coverage is not available; completeness cannot be determined.',
    coverageReturned: 'Records returned',
    coverageTotal: 'Known total',
    completenessUnknown: 'The total is unknown; completeness cannot be determined.',
    errorDetails: 'Error details',
    technicalModel: 'Technical model identifier',
    outputFormat: 'Model output format',
    outputFormatHelp:
      'Controls structured model responses, including discovery, routing, programs, workflows and verifiers. Actual wire format appears in provider attempt details; native function calls use their own protocol.',
  },
  de: {
    title: 'Chat & Tools Playground',
    intro:
      'Architekturvarianten mit eigenen Prompts vergleichen. Jede Zelle läuft einzeln und kann Provider-Aufrufe auslösen.',
    loading: 'Konfiguration wird geladen…',
    loadError: 'Konfiguration konnte nicht geladen werden.',
    retry: 'Erneut versuchen',
    column: 'Spalte',
    remove: 'Entfernen',
    discovery: 'Discovery',
    execution: 'Ausführung',
    codeRuntime: 'Laufzeit für Code',
    legacyRuntime: 'Playground-Interpreter',
    javaScriptRuntime: 'JavaScript (QuickJS)',
    routing: 'Routing',
    verification: 'Überprüfung',
    jevInProgram: 'JEV im Programm',
    repair: 'Reparatur',
    reuse: 'Wiederverwendung',
    repl: 'REPL',
    prompts: 'Prompts',
    addPrompt: 'Prompt hinzufügen',
    prompt: 'Prompt',
    fixture: 'Beispiel-Prompt',
    custom: 'Freier Prompt',
    scenario: 'Umgebung / Szenario',
    defaultScenario: 'Dein Arbeitsbereich (nur Lesen)',
    fixtureHelp:
      'Beispiel-Prompts lassen sich bearbeiten. Synthetische Prompts nutzen den synthetischen Arbeitsbereich.',
    synthetic: 'Testdaten',
    currentChat: 'Regulärer SARA-Chat',
    legacyChat: 'Playground-Modellprotokoll',
    currentChatHelp:
      'Führt den freigegebenen Prompt mit deinen aktuellen Einstellungen in einem privaten SARA-Chat aus.',
    chatReferenceUnavailable:
      'Verfügbar für freigegebene Testfälle im Arbeitsbereich mit unverändertem Prompt.',
    runAll: 'Alle vergleichen',
    run: 'Ausführen',
    rerun: 'Erneut ausführen',
    running: 'Wird ausgeführt…',
    completed: 'Abgeschlossen',
    runFailed: 'Fehlgeschlagen',
    empty: 'Noch nicht ausgeführt.',
    failed: 'Anfrage fehlgeschlagen',
    promptRequired: 'Bitte einen Prompt eingeben.',
    answer: 'Antwort',
    trace: 'Ablauf',
    requested: 'Angefordert',
    effective: 'Tatsächlich verwendet / Herkunft',
    submitted: 'Ausgeführter Prompt',
    coverage: 'Abdeckung',
    effects: 'Auswirkungen',
    elapsed: 'Dauer',
    unavailable: 'Nicht verfügbar',
    none: 'Keine',
    measurements: 'Messwerte',
    model: 'Modell',
    modelCalls: 'Modellaufrufe',
    toolCalls: 'Tool-Aufrufe',
    inputTokens: 'Eingabetoken',
    outputTokens: 'Ausgabetoken',
    cost: 'Kosten (USD)',
    attempts: 'Modellversuche',
    evidence: 'Belege',
    routingAdvice: 'Routing-Hinweis',
    removePrompt: 'Prompt entfernen',
    batchHelp:
      'Die Läufe starten nacheinander. Dauer und Kosten hängen von der Anzahl der Vergleiche ab.',
    options: 'Optionen',
    replay: 'Vorherigen Lauf wiederholen',
    codeOnly:
      'JEV im Programm, Wiederverwendung und REPL wirken bei Code und Delegieren oder wenn Auto eine dieser Varianten auswählt. Reparatur wirkt auch bei programmierbarer Discovery und Workflow.',
    measuredOnly: 'Gemessenes Routing wirkt nur bei automatischer Ausführung.',
    promptLimit: 'Maximal 12.000 Zeichen.',
    program: 'Programm',
    passed: 'Nachweislich bestanden',
    unscored: 'Nicht bewertet',
    verificationFailed: 'Überprüfung fehlgeschlagen',
    unknownVerification: 'Andere Überprüfung',
    estimatedCost: 'Geschätzte Kosten (USD)',
    diagnostics: 'Diagnose',
    coverageUnknown: 'Keine Abdeckungsdaten verfügbar; Vollständigkeit ist nicht bestimmbar.',
    coverageReturned: 'Zurückgegebene Datensätze',
    coverageTotal: 'Bekannte Gesamtzahl',
    completenessUnknown: 'Die Gesamtzahl ist unbekannt; Vollständigkeit ist nicht bestimmbar.',
    errorDetails: 'Fehlerdetails',
    technicalModel: 'Technische Modellkennung',
    outputFormat: 'Modell-Ausgabeformat',
    outputFormatHelp:
      'Steuert strukturierte Modellantworten, etwa für Discovery, Routing, Programme, Workflows und Überprüfungen. Das tatsächliche Übertragungsformat steht in den Provider-Versuchen; native Funktionsaufrufe nutzen ihr eigenes Protokoll.',
  },
} as const
const id = () => crypto.randomUUID()
const currentChatId = 'current-chat'
const cellKey = (rowId: string, columnId: string) => `${rowId}:${columnId}`
const canExecuteCode = (execution: Execution) =>
  execution === 'auto' || execution === 'code' || execution === 'delegate'
const defaults: Options = {
  discovery: 'catalog',
  execution: 'direct',
  routing: 'main',
  verification: 'none',
  jevInProgram: false,
  repair: false,
  reuse: false,
  repl: false,
  outputFormat: 'json',
}
const choiceLabels: Record<string, string> = {
  catalog: 'Catalog',
  search: 'Search',
  programmable: 'Programmable',
  broker: 'Broker',
  measured: 'Measured',
  auto: 'Auto',
  direct: 'Direct',
  code: 'Code',
  delegate: 'Delegate',
  workflow: 'Workflow',
  structured: 'Structured / IR',
  main: 'Main',
  jev: 'JEV',
  manual: 'Manual',
  none: 'None',
  deterministic: 'Deterministic',
  independent: 'Independent',
  json: 'JSON',
  schema: 'Schema',
  prompt: 'Prompt',
}
const germanChoiceLabels: Record<string, string> = {
  catalog: 'Katalog',
  search: 'Suche',
  programmable: 'Programmierbar',
  broker: 'Broker',
  auto: 'Automatisch',
  direct: 'Direkt',
  code: 'Code',
  delegate: 'Delegieren',
  workflow: 'Workflow',
  structured: 'Strukturiert / IR',
  main: 'Hauptmodell',
  jev: 'JEV',
  manual: 'Manuell',
  measured: 'Gemessen',
  none: 'Keine',
  deterministic: 'Deterministisch',
  independent: 'Unabhängig',
  json: 'JSON',
  schema: 'Schema',
  prompt: 'Prompt',
}
const choices = {
  discovery: ['catalog', 'search', 'programmable', 'broker'],
  execution: ['auto', 'direct', 'code', 'delegate', 'workflow', 'structured'],
  routing: ['main', 'jev', 'manual', 'measured'],
  verification: ['none', 'deterministic', 'jev', 'independent'],
  outputFormat: ['json', 'schema', 'prompt'],
} as const
const textValue = (value: unknown, unavailable: string): string =>
  value == null ? unavailable : typeof value === 'string' ? value : JSON.stringify(value, null, 2)
const freePresetModes = {
  'free-direct': 'native-batch',
  'free-code': 'javascript',
} as const

// Medians of elapsed_ms and recorded tokens_total in the 22 Nov controlled CSV, keyed by score series.
const presetBenchmark = {
  series: '2026-11-22',
  medians: {
    'native-pages': { elapsedMs: 24415, tokens: 74490.5 },
    'native-batch': { elapsedMs: 7311, tokens: 11078 },
    javascript: { elapsedMs: 9843, tokens: 3293 },
    workflow: { elapsedMs: 7320, tokens: 2969 },
    'auto-jev': { elapsedMs: 13449, tokens: 7092 },
  },
}

function freePresetMode(preset: Preset) {
  return preset.key === 'free-direct' || preset.key === 'free-code'
    ? freePresetModes[preset.key]
    : undefined
}

function presetAvailable(preset: Preset, fixture?: Fixture) {
  if (preset.fixtureIds && (!fixture || !preset.fixtureIds.includes(fixture.id))) return false
  if (!preset.fairMode) return true
  if (!fixture?.recommended) return false
  return (
    !fixture.id.startsWith('collective-') ||
    ['collective-read', 'native-batch', 'javascript'].includes(preset.fairMode)
  )
}

function presetOptions({
  name: _name,
  key: _key,
  description: _description,
  measured: _measured,
  fixtureIds: _fixtureIds,
  ...options
}: Preset) {
  return { ...defaults, ...options }
}

function displayedVerification(result: Result, requested?: Record<string, unknown>) {
  const input = (result.requested as Record<string, unknown> | undefined) ?? requested
  return input?.scenario === 'tenant' &&
    !input.fixtureId &&
    !input.fairMode &&
    !input.productChatReference &&
    input.execution !== 'chat'
    ? 'unscored'
    : result.verification
}

export function Playground() {
  const locale = useLocale()
  const t = locale.startsWith('de') ? messages.de : messages.en
  const copy = useTranslations('operations.playground')
  const format = useFormatter()
  const [config, setConfig] = useState<Configuration | null>(null)
  const [loadError, setLoadError] = useState('')
  const [reload, setReload] = useState(0)
  const [columns, setColumns] = useState<Column[]>([])
  const initializedColumns = useRef(false)
  const [showCurrentChat, setShowCurrentChat] = useState(true)
  const [rows, setRows] = useState<Row[]>([{ id: id(), prompt: '' }])
  const [cells, setCells] = useState<Record<string, Cell>>({})
  const [batchRunning, setBatchRunning] = useState(false)
  const batchActive = useRef(false)
  const pendingBaselines = useRef(new Map<string, Promise<Cell>>())
  const [historyRevision, setHistoryRevision] = useState(0)
  const running = batchRunning || Object.values(cells).some((cell) => cell.loading)
  const defaultScenario = config?.defaultScenario ?? 'tenant'
  const presets = config?.presets ?? []
  const measurementLabel = (measurement?: Measurement) =>
    measurement?.passed != null && measurement.of != null && measurement.series
      ? copy('seriesScore', {
          passed: measurement.passed,
          of: measurement.of,
          date: format.dateTime(new Date(measurement.series), {
            day: 'numeric',
            month: 'numeric',
            timeZone: 'UTC',
          }),
        })
      : copy('unmeasured')
  const currentChat: Column = {
    ...defaults,
    id: currentChatId,
    name: t.currentChat,
    execution: 'chat',
    discovery: 'catalog',
    routing: 'manual',
    verification: 'deterministic',
  }
  const comparisonColumns = showCurrentChat ? [currentChat, ...columns] : columns
  const selectedPresetName = (preset: Preset) =>
    !preset.fairMode &&
    preset.execution === 'workflow' &&
    presets.some((other) => other.measured && other.name === preset.name)
      ? copy('freeWorkflow')
      : preset.name
  const scenarioName = (scenario: string) =>
    config?.scenarios?.find((item) => item.id === scenario)?.label ??
    (scenario === 'workspace' ? t.synthetic : t.defaultScenario)
  const selectedFixture = (row: Row) =>
    config?.fixtures.find((item) => item.id === row.fixtureId && item.prompt === row.prompt)
  const domainHint = (row: Row) => {
    const domains = config?.labDomains
    if (!domains || (row.scenario ?? defaultScenario) !== 'tenant') return null
    const domainList = (keys: LabDomain[]) => format.list(keys.map((key) => copy(`domains.${key}`)))
    return (
      <p className={ui.help}>
        {copy('domainHelp', {
          available: domainList(domains.available),
          unavailable: domainList(domains.unavailable),
        })}{' '}
        {copy('fixtureDomainHelp', {
          domains: domainList(domains.fixedFixtureDomains),
          fixture:
            config?.fixtures.find((item) => item.id === domains.fixedFixtureId)?.label ??
            domains.fixedFixtureId,
        })}
      </p>
    )
  }
  const productChatFixture = (row: Row) =>
    (row.scenario ?? defaultScenario) === 'tenant'
      ? config?.fixtures.find(
          (fixture) =>
            fixture.id === row.fixtureId &&
            fixture.productChatReference === true &&
            fixture.prompt === row.prompt
        )
      : undefined
  const visibleCell = (row: Row, column: Column) => {
    const cell = cells[cellKey(row.id, column.id)]
    if (column.id !== currentChatId) return cell
    const fixture = productChatFixture(row)
    return fixture &&
      cell?.requested.productChatReference === true &&
      cell.requested.fixtureId === fixture.id &&
      cell.requested.prompt === fixture.prompt
      ? cell
      : undefined
  }
  useEffect(() => {
    const controller = new AbortController()
    setLoadError('')
    request<Configuration>('/api/admin/playground', locale, { signal: controller.signal })
      .then((data) => {
        setConfig(data)
        if (!initializedColumns.current) {
          initializedColumns.current = true
          const initial: Preset[] = data.defaultColumns?.length
            ? data.defaultColumns
            : [{ ...data.defaults, name: `${t.column} 1` }]
          setColumns(
            initial
              .filter((item) => item.execution !== 'chat')
              .map((item) => {
                const index = data.presets?.findIndex((preset) => preset.key === item.key) ?? -1
                return {
                  ...presetOptions(item),
                  id: id(),
                  name: item.name,
                  template: item.key != null && index >= 0 ? String(index) : undefined,
                }
              })
          )
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : '—')
      })
    return () => controller.abort()
  }, [reload, locale])
  const removeColumn = (columnId: string) => {
    if (columnId === currentChatId) setShowCurrentChat(false)
    else setColumns((previous) => previous.filter((column) => column.id !== columnId))
    setCells((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([key]) => !key.endsWith(`:${columnId}`)))
    )
  }
  const renameColumn = (columnId: string, name: string) =>
    setColumns((previous) =>
      previous.map((column) => (column.id === columnId ? { ...column, name } : column))
    )
  const duplicateColumn = (column: Column) => {
    const duplicate = {
      ...column,
      id: id(),
      name: copy('duplicateColumnName', { name: column.name }),
    }
    setColumns((previous) => [...previous, duplicate])
    setRows((previous) =>
      previous.map((row) => {
        const selection = row.templates?.[column.id]
        return selection === undefined
          ? row
          : { ...row, templates: { ...row.templates, [duplicate.id]: selection } }
      })
    )
  }
  const updateRow = (rowId: string, change: Partial<Row>) =>
    setRows((previous) => previous.map((row) => (row.id === rowId ? { ...row, ...change } : row)))
  const chooseTemplate = (rowId: string, columnId: string, template: string | Options) =>
    setRows((previous) =>
      previous.map((row) =>
        row.id === rowId ? { ...row, templates: { ...row.templates, [columnId]: template } } : row
      )
    )
  const columnOptionsFor = (row: Row, column: Column): Options => {
    const { id: _id, name: _name, template: _template, ...options } = column
    const selection = row.templates?.[column.id]
    if (typeof selection === 'object') return selection
    const preset = presets[Number(selection)]
    return preset ? presetOptions(preset) : options
  }
  const runJob = async (requested: Record<string, unknown>): Promise<RunStatus> => {
    let submitted = false
    try {
      let job = await request<RunStatus>('/api/admin/playground/run', locale, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'respond-async' },
        body: JSON.stringify(requested),
      })
      submitted = true
      while (job.status === 'queued' || job.status === 'running') {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        job = await request<RunStatus>(
          `/api/admin/playground/runs/${encodeURIComponent(job.id)}`,
          locale
        )
      }
      return job
    } finally {
      if (submitted) setHistoryRevision((previous) => previous + 1)
    }
  }

  const runResult = async (requested: Record<string, unknown>): Promise<Cell> => {
    try {
      const job = await runJob(requested)
      if (!job.result) return { requested, runId: job.id, error: job.error || t.failed }
      return { requested, result: job.result, runId: job.id }
    } catch (error) {
      return { requested, error: error instanceof Error ? error.message : t.failed }
    }
  }

  const baseline = async (row: Row, batch?: Map<string, Promise<Cell>>, replay?: Cell) => {
    const fixture = productChatFixture(row)
    if (!fixture) return
    const { id: _id, name: _name, template: _template, ...options } = currentChat
    const requested = {
      ...options,
      prompt: fixture.prompt,
      scenario: 'tenant',
      fixtureId: fixture.id,
      productChatReference: true,
      ...(replay?.runId ? { replayOf: replay.runId } : {}),
    }
    const identity = JSON.stringify([fixture.id, fixture.prompt])
    const key = cellKey(row.id, currentChat.id)
    let pending = batch?.get(identity) ?? pendingBaselines.current.get(identity)
    if (!pending) {
      pending = runResult(requested).then((result) => {
        pendingBaselines.current.delete(identity)
        return result
      })
      pendingBaselines.current.set(identity, pending)
    }
    batch?.set(identity, pending)
    setCells((previous) => ({ ...previous, [key]: { loading: true, requested } }))
    const result = await pending
    setCells((previous) => ({ ...previous, [key]: result }))
  }

  const run = async (
    row: Row,
    column: Column,
    replay?: Cell,
    batch?: Map<string, Promise<Cell>>
  ) => {
    if (column.id === currentChatId) return baseline(row, batch, replay)

    const key = cellKey(row.id, column.id)
    const { codeRuntime, ...options } = columnOptionsFor(row, column)
    const requested: Record<string, unknown> = replay?.runId
      ? { ...replay.requested, replayOf: replay.runId }
      : {
          prompt: row.prompt,
          templateName: (() => {
            const selected = row.templates?.[column.id] ?? column.template
            const preset = typeof selected === 'string' ? presets[Number(selected)] : undefined
            return preset?.key ?? preset?.fairMode ?? preset?.name ?? 'custom'
          })(),
          scenario: row.scenario ?? defaultScenario,
          ...(row.fixtureId ? { fixtureId: row.fixtureId } : {}),
          ...options,
          ...(!options.fairMode && canExecuteCode(options.execution) && codeRuntime
            ? { codeRuntime }
            : {}),
        }
    setCells((previous) => ({ ...previous, [key]: { loading: true, requested } }))
    const result = await runResult(requested)
    setCells((previous) => ({ ...previous, [key]: result }))
    if (!showCurrentChat) return
    await baseline(
      {
        ...row,
        prompt: typeof requested.prompt === 'string' ? requested.prompt : row.prompt,
        scenario: typeof requested.scenario === 'string' ? requested.scenario : row.scenario,
        fixtureId: typeof requested.fixtureId === 'string' ? requested.fixtureId : undefined,
      },
      batch
    )
  }

  const replayHistory = async (history: HistoryEntry, run: RunStatus) => {
    const requested = run.input ?? run.result?.requested
    const options =
      requested && typeof requested === 'object' && !Array.isArray(requested)
        ? (requested as Record<string, unknown>)
        : {}
    return runJob({
      ...options,
      prompt: history.prompt,
      scenario: history.scenario,
      execution: history.execution,
      replayOf: history.id,
    })
  }

  const forgetRun = (runId: string) => {
    setCells((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([, cell]) => cell.runId !== runId))
    )
    setHistoryRevision((previous) => previous + 1)
  }
  const runAll = async () => {
    if (batchActive.current || comparisonColumns.length === 0) return
    batchActive.current = true
    setBatchRunning(true)
    try {
      const jobs = rows.flatMap((row) =>
        (columns.length ? columns : comparisonColumns).map((column) => ({
          row: { ...row },
          column: { ...column },
        }))
      )
      const baselines = new Map<string, Promise<Cell>>()
      for (const { row, column } of jobs) {
        if (column.id === currentChatId && !productChatFixture(row)) continue
        if (row.prompt.trim()) await run(row, column, undefined, baselines)
        else
          setCells((previous) => ({
            ...previous,
            [cellKey(row.id, column.id)]: {
              error: t.promptRequired,
              requested: { prompt: row.prompt },
            },
          }))
      }
    } finally {
      batchActive.current = false
      setBatchRunning(false)
    }
  }
  return (
    <AdminPage
      title={t.title}
      description={t.intro}
      actions={
        <RunHistory
          locale={locale}
          revision={historyRevision}
          scenarioName={scenarioName}
          executionName={(execution, productChatReference) =>
            execution === 'chat'
              ? productChatReference
                ? t.currentChat
                : t.legacyChat
              : ((locale.startsWith('de') ? germanChoiceLabels : choiceLabels)[execution] ??
                t.unavailable)
          }
          onDelete={forgetRun}
          onReplay={replayHistory}
          replayDisabled={running}
          renderResult={(result, requested) => (
            <RunResult result={result} requested={requested} locale={locale} labels={t} />
          )}
        />
      }
    >
      <Tabs defaultValue="comparison">
        <TabsList aria-label={copy('leaderboard.title')}>
          <TabsTrigger value="comparison">{copy('leaderboard.comparison')}</TabsTrigger>
          <TabsTrigger value="leaderboard">{copy('leaderboard.title')}</TabsTrigger>
        </TabsList>
        <TabsContent value="comparison">
      {!config ? (
        loadError ? (
          <Alert
            tone="danger"
            icon="status.error"
            title={t.loadError}
            description={loadError}
          >
            <div className={ui.blockSmall}>
              <Button
                variant="neutral"
                size="sm"
                onClick={() => setReload((value) => value + 1)}
              >
                {t.retry}
              </Button>
            </div>
          </Alert>
        ) : (
          <div className={ui.sections} role="status" aria-label={t.loading}>
            <Card>
              <div className={ui.stack}>
                <Skeleton size="sm" />
                <Skeleton size="lg" />
                <Skeleton size="lg" />
              </div>
            </Card>
          </div>
        )
      ) : (
        <div className={ui.sections}>
          {config.seriesResults && <StrategyResults series={config.seriesResults} />}
          <section aria-labelledby="playground-prompts">
            <div className={ui.between}>
              <h2 id="playground-prompts" className={ui.heading}>
                {t.prompts}
              </h2>
              <div className={ui.row}>
                <Button
                  variant="neutral"
                  onClick={() => setRows((previous) => [...previous, { id: id(), prompt: '' }])}
                >
                  {t.addPrompt}
                </Button>
                <Button
                  disabled={running || comparisonColumns.length === 0}
                  onClick={() => void runAll()}
                >
                  {batchRunning ? t.running : t.runAll}
                </Button>
              </div>
            </div>
            <p className={ui.help}>{t.batchHelp}</p>
            <div className={ui.prompts}>
              {rows.map((row, rowIndex) => (
                <article key={row.id}>
                  <Card>
                    <div className={ui.between}>
                      <h3 className={ui.subheading}>
                        {t.prompt} {rowIndex + 1}
                      </h3>
                      <Button
                        variant="ghost"
                        disabled={rows.length === 1}
                        aria-label={`${t.removePrompt} ${rowIndex + 1}`}
                        onClick={() =>
                          setRows((previous) => previous.filter((item) => item.id !== row.id))
                        }
                      >
                        {t.remove}
                      </Button>
                    </div>
                    <div className={ui.promptForm}>
                      <div>
                        <label
                          className={ui.label}
                          htmlFor={`prompt-${row.id}`}
                        >
                          {t.prompt}
                        </label>
                        <Textarea
                          id={`prompt-${row.id}`}
                          rows={3}
                          maxLength={12000}
                          aria-describedby={`prompt-limit-${row.id}`}
                          value={row.prompt}
                          onChange={(event) => {
                            const prompt = event.target.value
                            updateRow(row.id, {
                              prompt,
                              ...(row.fixtureId && selectedFixture(row)?.prompt !== prompt
                                ? { fixtureId: undefined, templates: undefined }
                                : {}),
                            })
                          }}
                        />
                        <p
                          id={`prompt-limit-${row.id}`}
                          className={ui.help}
                        >
                          {t.promptLimit}
                        </p>
                        {domainHint(row)}
                      </div>
                      <div>
                        <p className={ui.label}>{t.scenario}</p>
                        <Select
                          value={row.scenario ?? defaultScenario}
                          onValueChange={(value) =>
                            updateRow(row.id, {
                              scenario: value,
                              fixtureId: undefined,
                              templates: undefined,
                            })
                          }
                        >
                          <SelectTrigger aria-label={`${t.scenario} ${rowIndex + 1}`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {!(config.scenarios ?? []).some(
                              (scenario) => scenario.id === defaultScenario
                            ) && (
                              <SelectItem value={defaultScenario}>{t.defaultScenario}</SelectItem>
                            )}
                            {(config.scenarios ?? []).map((scenario) => (
                              <SelectItem key={scenario.id} value={scenario.id}>
                                {scenario.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {config.scenarios?.find(
                          (scenario) => scenario.id === (row.scenario ?? defaultScenario)
                        )?.description && (
                          <p className={ui.help}>
                            {
                              config.scenarios.find(
                                (scenario) => scenario.id === (row.scenario ?? defaultScenario)
                              )?.description
                            }
                          </p>
                        )}
                      </div>
                      <div>
                        <p className={ui.label}>{t.fixture}</p>
                        <Select
                          value={row.fixtureId ?? 'custom'}
                          onValueChange={(value) => {
                            const fixture = config.fixtures.find((item) => item.id === value)
                            updateRow(
                              row.id,
                              fixture
                                ? {
                                    fixtureId: fixture.id,
                                    prompt: fixture.prompt,
                                    scenario: fixture.scenario ?? defaultScenario,
                                    templates: undefined,
                                  }
                                : { fixtureId: undefined, templates: undefined }
                            )
                          }}
                        >
                          <SelectTrigger aria-label={`${t.fixture} ${rowIndex + 1}`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="custom">{t.custom}</SelectItem>
                            {config.fixtures.map((fixture) => (
                              <SelectItem key={fixture.id} value={fixture.id}>
                                {fixture.label}
                                {fixture.scenario === 'workspace' && ` · ${t.synthetic}`}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <p className={ui.help}>{t.fixtureHelp}</p>
                      </div>
                    </div>
                  </Card>
                </article>
              ))}
            </div>
          </section>
          <section aria-label={copy('comparisonColumns')}>
            <div className={ui.rowEnd}>
              {!showCurrentChat && (
                <Button variant="neutral" onClick={() => setShowCurrentChat(true)}>
                  {copy('restoreChatColumn')}
                </Button>
              )}
              <Button
                variant="neutral"
                onClick={() =>
                  setColumns((previous) => [
                    ...previous,
                    {
                      ...defaults,
                      ...config.defaults,
                      id: id(),
                      name: `${t.column} ${previous.length + 1}`,
                    },
                  ])
                }
              >
                {copy('addColumn')}
              </Button>
            </div>
            <div className={ui.columns} >
              {comparisonColumns.map((column) => {
                const isChat = column.id === currentChatId
                return (
                  <Card key={column.id} data-playground-column={column.id}>
                    {isChat ? (
                      <h3 className={ui.subheading}>{column.name}</h3>
                    ) : (
                      <>
                        <label
                          className={ui.label}
                          htmlFor={`column-${column.id}`}
                        >
                          {copy('columnName')}
                        </label>
                        <Input
                          id={`column-${column.id}`}
                          value={column.name}
                          onChange={(event) => renameColumn(column.id, event.target.value)}
                        />
                      </>
                    )}
                    <div className={ui.rowAfter}>
                      {!isChat && (
                        <Button
                          variant="neutral"
                          disabled={running}
                          onClick={() => duplicateColumn(column)}
                        >
                          {copy('duplicateColumn')}
                        </Button>
                      )}
                      <Button
                        variant="neutral"
                        disabled={running}
                        aria-label={copy('removeNamedColumn', { name: column.name || t.column })}
                        onClick={() => removeColumn(column.id)}
                      >
                        {copy('removeColumn')}
                      </Button>
                    </div>
                    {isChat && (
                      <p className={ui.help}>{t.currentChatHelp}</p>
                    )}
                    {rows.map((row, rowIndex) => {
                      const unavailable = isChat && !productChatFixture(row)
                      const cell = visibleCell(row, column)
                      const result = cell?.result
                      const fixture = selectedFixture(row)
                      const recommendations =
                        fixture?.recommended ??
                        ((row.scenario ?? defaultScenario) === 'tenant' && !row.fixtureId
                          ? config.freeRecommended
                          : undefined)
                      const options = columnOptionsFor(row, column)
                      const variant = canExecuteCode(options.execution) ? 'code' : 'direct'
                      const recommended = recommendations?.[variant]
                      const recommendedIndex = recommended
                        ? presets.findIndex(
                            (preset) =>
                              presetAvailable(preset, fixture) &&
                              (recommended.fairMode
                                ? preset.fairMode === recommended.fairMode
                                : preset.key === `free-${variant}`)
                          )
                        : -1
                      const recommendation = presets[recommendedIndex]
                      const selection = row.templates?.[column.id] ?? column.template
                      const template = typeof selection === 'string' ? selection : 'custom'
                      const cellPreset = presets[Number(template)]
                      const measuredPreset = cellPreset && (cellPreset.measured ? cellPreset : presets.find((preset) => preset.fairMode === freePresetMode(cellPreset) && preset.measured))
                      const updateOptions = (change: Partial<Options>) =>
                        chooseTemplate(row.id, column.id, { ...options, ...change })
                      const editable = !cell?.loading && !batchRunning
                      return (
                        <div key={row.id} className={ui.blockTight}>
                          {rows.length > 1 && (
                            <h4 className={ui.subheading}>
                              {t.prompt} {rowIndex + 1}
                            </h4>
                          )}
                          {!isChat && (
                            <>
                              <p className={ui.strong}>
                                {cellPreset
                                  ? selectedPresetName(cellPreset)
                                  : copy('columnSettings')}
                              </p>
                              <p className={ui.muted}>
                                {measurementLabel(measuredPreset?.measured)}
                              </p>
                              <TemplatePicker
                                columnName={column.name || t.column}
                                disabled={!editable}
                                fixture={fixture}
                                presets={presets}
                                selected={template}
                                onSelect={(value) => chooseTemplate(row.id, column.id, value)}
                                measurementLabel={measurementLabel}
                                presetName={selectedPresetName}
                              />
                              {recommended &&
                                recommendation &&
                                recommendedIndex !== Number(template) && (
                                  <div className={ui.tight}>
                                    <p className={ui.muted}>
                                      {copy('namedRecommendation', {
                                        name: selectedPresetName(recommendation),
                                        score: recommended.fairMode
                                          ? measurementLabel(recommended)
                                          : copy('freePresetScore', { score: measurementLabel(recommended) }),
                                      })}
                                    </p>
                                    <Button
                                      variant="neutral"
                                      disabled={!editable}
                                      onClick={() =>
                                        chooseTemplate(row.id, column.id, String(recommendedIndex))
                                      }
                                    >
                                      {copy('takeRecommendation')}
                                    </Button>
                                  </div>
                                )}
                              <ColumnAdvancedSettings
                                columnName={column.name || t.column}
                                controlledHelp={config.controlledHelp}
                                disabled={!editable}
                                options={options}
                                updateOptions={updateOptions}
                              />
                            </>
                          )}
                          <Button
                            variant="primary"
                            title={!row.prompt.trim() ? t.promptRequired : unavailable ? t.chatReferenceUnavailable : undefined}
                            disabled={unavailable || !row.prompt.trim() || !editable}
                            onClick={() => void run(row, column)}
                          >
                            {cell?.loading ? t.running : cell ? t.rerun : t.run}
                          </Button>
                          {!cell && (
                            <p className={ui.mutedAfter}>
                              {unavailable ? t.chatReferenceUnavailable : t.empty}
                            </p>
                          )}
                          {cell?.loading && (
                            <p className={ui.block} role="status">
                              {t.running}
                            </p>
                          )}
                          {cell?.error && (
                            <div className={ui.block} role="alert">
                              <p className={ui.danger}>{t.failed}</p>
                              <Accordion type="single" collapsible>
                                <AccordionItem value="error">
                                  <AccordionTrigger>{t.errorDetails}</AccordionTrigger>
                                  <AccordionContent>
                                    <p className={ui.preText}>{cell.error}</p>
                                  </AccordionContent>
                                </AccordionItem>
                              </Accordion>
                            </div>
                          )}
                          {result && (
                            <div className={ui.blockStack}>
                              {cell?.runId && (
                                <div>
                                  <Button
                                    variant="ghost"
                                    disabled={batchRunning}
                                    onClick={() => void run(row, column, cell)}
                                  >
                                    {t.replay}
                                  </Button>
                                </div>
                              )}
                              <RunResult
                                result={result}
                                requested={cell?.requested}
                                locale={locale}
                                labels={t}
                              />
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </Card>
                )
              })}
            </div>
          </section>
        </div>
      )}
        </TabsContent>
        <TabsContent value="leaderboard"><Leaderboard locale={locale} /></TabsContent>
      </Tabs>
    </AdminPage>
  )
}

function ColumnAdvancedSettings({
  columnName,
  controlledHelp,
  disabled,
  options,
  updateOptions,
}: {
  columnName: string
  controlledHelp?: string
  disabled: boolean
  options: Options
  updateOptions: (change: Partial<Options>) => void
}) {
  const locale = useLocale()
  const labels = locale.startsWith('de') ? messages.de : messages.en
  const t = useTranslations('operations.playground')

  return (
    <Accordion type="single" collapsible>
      <AccordionItem value="advanced">
        <AccordionTrigger>{t('advanced')}</AccordionTrigger>
        <AccordionContent>
          {options.fairMode ? (
            <p className={ui.muted}>{controlledHelp}</p>
          ) : (
            <>
              <div className={ui.pairAfter}>
                {(Object.keys(choices) as (keyof typeof choices)[]).map((key) => (
                  <div key={key}>
                    <p className={ui.label}>{labels[key]}</p>
                    <Select
                      disabled={disabled}
                      value={options[key]}
                      onValueChange={(value) => updateOptions({ [key]: value })}
                    >
                      <SelectTrigger aria-label={`${labels[key]} ${columnName}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {choices[key].map((value) => (
                          <SelectItem key={value} value={value}>
                            {locale.startsWith('de')
                              ? germanChoiceLabels[value]
                              : choiceLabels[value]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {key === 'execution' && canExecuteCode(options.execution) && (
                      <div className={ui.blockSmall}>
                        <p className={ui.label}>{labels.codeRuntime}</p>
                        <Select
                          disabled={disabled}
                          value={options.codeRuntime ?? 'legacy'}
                          onValueChange={(value) =>
                            updateOptions({
                              codeRuntime: value === 'javascript' ? 'javascript' : 'legacy',
                            })
                          }
                        >
                          <SelectTrigger aria-label={`${labels.codeRuntime} ${columnName}`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="legacy">{labels.legacyRuntime}</SelectItem>
                            <SelectItem value="javascript">{labels.javaScriptRuntime}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                    {key === 'routing' &&
                      options.routing === 'measured' &&
                      options.execution !== 'auto' && (
                        <p className={ui.help}>{labels.measuredOnly}</p>
                      )}
                    {key === 'outputFormat' && (
                      <p className={ui.help}>
                        {labels.outputFormatHelp}
                      </p>
                    )}
                  </div>
                ))}
              </div>
              <fieldset className={ui.blockTight}>
                <legend className={ui.label}>{labels.options}</legend>
                {(['jevInProgram', 'repair', 'reuse', 'repl'] as const).map((key) => (
                  <label key={key} className={ui.check}>
                    <Checkbox
                      disabled={disabled}
                      checked={options[key]}
                      onCheckedChange={(checked) => updateOptions({ [key]: checked === true })}
                    />
                    {labels[key]}
                  </label>
                ))}
                <p className={ui.muted}>{labels.codeOnly}</p>
              </fieldset>
            </>
          )}
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

type PresetChoice = {
  preset: Preset
  value: string
  disabled: boolean
  recommended?: boolean
}

function TemplatePicker({
  columnName,
  disabled,
  fixture,
  presets,
  selected,
  onSelect,
  measurementLabel,
  presetName,
}: {
  columnName: string
  disabled: boolean
  fixture?: Fixture
  presets: Preset[]
  selected: string
  onSelect: (value: string) => void
  measurementLabel: (measurement?: Measurement) => string
  presetName: (preset: Preset) => string
}) {
  const t = useTranslations('operations.playground')
  const format = useFormatter()
  const measured: PresetChoice[] = []
  const lab: PresetChoice[] = []
  presets.forEach((preset, index) => {
    const freeMode = freePresetMode(preset)
    if (
      freeMode &&
      presets.some((candidate) => candidate.fairMode === freeMode && candidate.measured)
    ) {
      return
    }
    if (preset.measured) {
      // The two recommended strategies each have a controlled and a free configuration.
      // A single row applies the configuration that can run for the current prompt.
      const freeIndex = preset.fairMode
        ? presets.findIndex((candidate) => freePresetMode(candidate) === preset.fairMode)
        : -1
      const choiceIndex = presetAvailable(preset, fixture) ? index : freeIndex
      measured.push({
        preset,
        value: String(choiceIndex),
        disabled: choiceIndex < 0,
        recommended: freeIndex >= 0,
      })
    } else {
      lab.push({ preset, value: String(index), disabled: !presetAvailable(preset, fixture) })
    }
  })

  const renderPresets = (choices: PresetChoice[], label: string) => (
    <Table aria-label={label}>
      <TableHeader><TableRow className={ui.presetRow}><TableHead className={ui.span3}>{t('choosePreset')}</TableHead><TableHead numeric>{t('presetScore')}</TableHead><TableHead numeric>{t('medianDuration')}</TableHead><TableHead numeric>{t('medianTokens')}</TableHead></TableRow></TableHeader>
      <TableBody
        emptyColumnCount={4}
        emptyState={{ state: 'empty', title: t('unmeasured'), description: null }}
      >
        {choices.map(({ preset, value, disabled: unavailable, recommended }) => {
          const mode = preset.fairMode
          const medians =
            preset.measured?.series === presetBenchmark.series && mode && mode !== 'collective-read' && mode !== 'javascript-sdk'
              ? presetBenchmark.medians[mode]
              : undefined
          const name = presetName(preset)
          return (
            <TableRow key={name} className={ui.presetRow}>
              <TableCell className={ui.span3}>
                <DialogClose asChild>
                  <Button variant="ghost" align="start" aria-disabled={unavailable}
                    title={unavailable ? t('presetFixtureRequired') : undefined}
                    aria-pressed={value === selected} onClick={(event) => { if (unavailable) event.preventDefault(); else onSelect(value) }}>
                    <span className={ui.start}>
                      <span className={ui.presetName}>{name}</span>
                      {recommended && <Badge>{t('presetGroups.recommended')}</Badge>}
                      {preset.description && <span className={ui.mutedBlock}>{preset.description}</span>}
                      {unavailable && <span className={ui.mutedBlock}>{t('presetFixtureRequired')}</span>}
                    </span>
                  </Button>
                </DialogClose>
              </TableCell>
              <TableCell><div className={ui.numberNoWrap}>{measurementLabel(preset.measured)}</div></TableCell>
              <TableCell><div className={ui.number}>{medians ? t('milliseconds', { value: medians.elapsedMs }) : t('unmeasured')}</div></TableCell>
              <TableCell><div className={ui.number}>{medians ? format.number(medians.tokens) : t('unmeasured')}</div></TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          variant="neutral"
          disabled={disabled}
          aria-label={t('columnPreset', { name: columnName })}
        >
          {t('choosePreset')}
        </Button>
      </DialogTrigger>
      <DialogContent title={t('choosePreset')} closeLabel={t('closePresetPicker')} width="wide">
        <h3 className={ui.subheading}>{t('presetGroups.measured')}</h3>
        {renderPresets(measured, t('presetGroups.measured'))}
        <Accordion type="single" collapsible>
          <AccordionItem value="lab">
            <AccordionTrigger>{t('presetGroups.lab')}</AccordionTrigger>
            <AccordionContent>{renderPresets(lab, t('presetGroups.lab'))}</AccordionContent>
          </AccordionItem>
        </Accordion>
        <DialogClose asChild>
          <Button variant="ghost" onClick={() => onSelect('custom')}>
            {t('columnSettings')}
          </Button>
        </DialogClose>
      </DialogContent>
    </Dialog>
  )
}

function StrategyResults({ series }: { series: SeriesResults }) {
  const t = useTranslations('operations.playground')
  const format = useFormatter()
  return (
    <section aria-labelledby="playground-series" className={ui.tight}>
      <h2 id="playground-series" className={ui.subheading}>
        {t('seriesTitle')}
      </h2>
      <p className={ui.muted}>
        {t('seriesSummary', {
          date: format.dateTime(new Date(series.series), { dateStyle: 'medium', timeZone: 'UTC' }),
          state: t(`seriesState.${series.status ?? 'interim'}`),
          planned: series.plannedPerMode,
        })}
      </p>
      <Table aria-labelledby="playground-series">
        <TableHeader>
          <TableRow>
            <TableHead>{t('strategy')}</TableHead>
            <TableHead>{t('known')}</TableHead>
            <TableHead>{t('holdout')}</TableHead>
            <TableHead>{t('readScope')}</TableHead>
            <TableHead>{t('medianDuration')}</TableHead>
            <TableHead>{t('medianTokens')}</TableHead>
            <TableHead>{t('medianCost')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody
          emptyColumnCount={7}
          emptyState={{ state: 'empty', title: t('unmeasured'), description: null }}
        >
          {series.rows.map((row) => (
            <TableRow key={row.fairMode}>
              <TableCell>
                <p className={ui.strong}>{t(`strategies.${row.fairMode}.name`)}</p>
                <p className={ui.muted}>
                  {t(`strategies.${row.fairMode}.description`)}
                </p>
              </TableCell>
              <TableCell>
                {t('notRun', { count: series.knownRuns, planned: series.plannedPerMode })}
              </TableCell>
              <TableCell>{t('score', { passed: row.passed, of: row.of })}</TableCell>
              <TableCell>
                <p>{t('strictScopeScore', { passed: row.strictScope, of: row.of })}</p>
                <p className={ui.muted}>
                  {t('scopeMedians', {
                    pages: row.pages,
                    rows: row.rows,
                    wire: row.dbWire,
                    total: row.dbTotal,
                  })}
                </p>
              </TableCell>
              <TableCell>{t('milliseconds', { value: row.elapsedMs })}</TableCell>
              <TableCell>{format.number(row.tokens)}</TableCell>
              <TableCell>
                {format.number(row.estimatedUsd, {
                  style: 'currency',
                  currency: 'USD',
                  maximumFractionDigits: 7,
                })}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  )
}

function RunResult({
  result,
  requested,
  locale,
  labels,
}: {
  result: Result
  requested?: Record<string, unknown>
  locale: string
  labels: (typeof messages)[keyof typeof messages]
}) {
  const t = useTranslations('operations.playground')
  const m = result.measurements
  const attempts = result.modelAttempts ?? []
  const model =
    attempts.find(
      (attempt) => attempt.model && ['chat', 'delegate', 'main'].includes(attempt.purpose ?? '')
    )?.model ?? attempts.find((attempt) => attempt.model)?.model
  const modelName = model ? readableModel(model) : null
  const input = (result.requested as Record<string, unknown> | undefined) ?? requested
  const prompt = input?.prompt
  const storedJudgment = result.evidence?.find(
    (item): item is { kind: string; detail: string } =>
      typeof item === 'object' &&
      item !== null &&
      'kind' in item &&
      item.kind === 'second_verification' &&
      'detail' in item &&
      typeof item.detail === 'string'
  )
  const judgment = result.modelJudgment
  const verification = displayedVerification(result, requested)
  const benchmark = result.benchmark
  const outcome = benchmark?.outcome
  const scores = [
    [t('firstTryPass'), benchmark?.first_try_pass],
    [t('repairedPass'), benchmark?.repaired_pass],
    [t('finalFail'), benchmark?.final_fail],
    [t('contentCorrect'), outcome?.answerContentCorrect],
    [t('formatCorrect'), outcome?.answerFormatCorrect],
    [t('expectedReadScope'), outcome?.sourceCoverage],
  ] as const
  const lacksCollectionCoverage = result.readCoverage === undefined && input?.execution !== 'chat'
  const details: [string, unknown][] = [
    [labels.submitted, prompt],
    [labels.requested, result.requested ?? requested],
    [labels.effective, result.effective],
    [labels.verification, verification],
    [labels.attempts, result.modelAttempts],
    [labels.trace, result.trace],
    [labels.evidence, result.evidence],
    [labels.routingAdvice, result.routingAdvice],
    [labels.effects, result.effects],
  ]
  if (modelName !== model && model) details.push([labels.technicalModel, model])
  if (result.status === 'failed' && result.answer) details.push([labels.errorDetails, result.answer])
  if (m?.db_counter_reason) details.push([t('dbMeasurementDetail'), m.db_counter_reason])
  if (result.program) details.push([labels.program, result.program])

  return (
    <div className={ui.stack}>
      <div className={ui.row}>
        <Badge tone={result.status === 'completed' ? 'success' : 'warning'}>
          {result.status === 'completed'
            ? labels.completed
            : result.status === 'failed'
              ? labels.runFailed
              : result.status}
        </Badge>
        <Badge
          tone={
            verification === 'pass' ? 'success' : verification === 'fail' ? 'warning' : 'neutral'
          }
        >
          {verification === 'pass'
            ? labels.passed
            : verification === 'fail'
              ? labels.verificationFailed
              : verification === 'unscored'
                ? labels.unscored
                : `${labels.unknownVerification}: ${textValue(verification, labels.unavailable)}`}
        </Badge>
      </div>
      {modelName && (
        <p className={ui.breakWords}>
          {labels.model}: {modelName}
        </p>
      )}
      {result.status !== 'failed' && (
        <div>
          <p className={ui.strong}>{labels.answer}</p>
          <p className={ui.preText}>
            {result.answer || labels.unavailable}
          </p>
        </div>
      )}
      <div>
        <p className={ui.strong}>{t('scoring')}</p>
        <dl>
          {scores.map(([label, value]) => (
            <div key={label} className={ui.row}>
              <dt>{label}</dt>
              <dd>{value == null ? t('unmeasured') : value ? t('yes') : t('no')}</dd>
            </div>
          ))}
        </dl>
        {(judgment || storedJudgment) && (
          <div className={ui.blockSmall}>
            <p className={ui.strong}>{t('modelJudgment')}</p>
            {judgment?.outcome && <p>{t(`judgment.${judgment.outcome}`)}</p>}
            <p className={ui.preText}>
              {judgment?.rationale ?? storedJudgment?.detail}
            </p>
          </div>
        )}
      </div>
      <div>
        <p className={ui.strong}>{labels.coverage}</p>
        {result.readCoverage?.length ? (
          <ul className={ui.tight}>
            {result.readCoverage.map(({ tool, scope, pages, rows, complete, total }, index) => {
              const filters = [
                scope.query && t('queryScope', { query: scope.query }),
                scope.status && t('statusScope', { status: scope.status }),
                scope.assignee && t('assigneeScope', { assignee: scope.assignee }),
              ].filter(Boolean)
              return (
                <li key={`${tool}-${index}`} className={ui.breakWords}>
                  <p>
                    <span className={ui.strong}>{tool}</span>
                    {' · '}
                    {scope.fixture ? t('fixedScope') : filters.join(' · ') || t('visibleScope')}
                  </p>
                  <p className={ui.muted}>
                    {t('readCounts', { pages, rows })}
                    {' · '}
                    {total === null ? t('unknownTotal') : t('knownTotal', { total })}
                    {' · '}
                    {complete ? t('fullCoverage') : t('partialCoverage')}
                  </p>
                </li>
              )
            })}
          </ul>
        ) : result.coverage == null ? (
          <p className={ui.muted}>
            {lacksCollectionCoverage ? t('coverageUnavailable') : labels.coverageUnknown}
          </p>
        ) : (
          <div className={ui.blockTiny}>
            <p>
              {labels.coverageReturned}: {result.coverage.returned.toLocaleString(locale)}
            </p>
            <p>
              {labels.coverageTotal}:{' '}
              {result.coverage.total == null
                ? labels.unavailable
                : result.coverage.total.toLocaleString(locale)}
            </p>
            {result.coverage.total == null && (
              <p className={ui.muted}>{labels.completenessUnknown}</p>
            )}
          </div>
        )}
      </div>
      <div>
        <p className={ui.strong}>{labels.measurements}</p>
        <p>
          {labels.elapsed}:{' '}
          {result.durationMs == null
            ? labels.unavailable
            : `${result.durationMs.toLocaleString(locale)} ms`}
        </p>
        <p>
          {labels.modelCalls}: {m?.modelCalls ?? labels.unavailable} · {labels.toolCalls}:{' '}
          {m?.toolCalls ?? labels.unavailable}
        </p>
        <p>
          {labels.inputTokens}: {m?.inputTokens ?? labels.unavailable} · {labels.outputTokens}:{' '}
          {m?.outputTokens ?? labels.unavailable}
        </p>
        <p>
          {labels.cost}:{' '}
          {m?.costUsd == null
            ? labels.unavailable
            : `$${m.costUsd.toLocaleString(locale, { maximumFractionDigits: 8 })}`}
        </p>
        <p>
          {labels.estimatedCost}:{' '}
          {m?.estimatedCostUsd == null
            ? labels.unavailable
            : `$${m.estimatedCostUsd.toLocaleString(locale, { maximumFractionDigits: 8 })}`}
        </p>
        <p>
          {t('dbWire')}: {m?.db_wire?.toLocaleString(locale) ?? t('unmeasured')}
        </p>
        <p>
          {t('dbTotal')}: {m?.db_total?.toLocaleString(locale) ?? t('unmeasured')}
        </p>
      </div>
      <Accordion type="single" collapsible>
        <AccordionItem value="diagnostics">
          <AccordionTrigger>{labels.diagnostics}</AccordionTrigger>
          <AccordionContent>
            <Accordion type="multiple">
              {details.map(([label, value]) => (
                <AccordionItem key={label} value={label}>
                  <AccordionTrigger>{label}</AccordionTrigger>
                  <AccordionContent>
                    <pre className={ui.preText}>
                      {Array.isArray(value) && value.length === 0
                        ? labels.none
                        : textValue(value, labels.unavailable)}
                    </pre>
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  )
}

// Chat model selections carry the provider model name as a base64url segment.
function readableModel(model: string): string {
  const parts = model.split(':')
  if (parts.length !== 6 || parts[0] !== 'chat-model' || parts[1] !== 'v1') return model
  const encoded = parts[5]
  if (!encoded) return model
  try {
    const bytes = Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), (char) =>
      char.charCodeAt(0)
    )
    return new TextDecoder().decode(bytes) || model
  } catch {
    return model
  }
}
