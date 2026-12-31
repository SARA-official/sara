import {
  collectiveCases,
  classesCases,
  classesFixtureSha256,
  fairCases,
  fairModes,
  fairPresets,
  fairRecommendations,
  holdoutFairCases,
  holdout2Cases,
  holdout2Sha256,
  productCases,
  type FairMode,
} from './fairCases'
import { tenantLabDomains } from './runtime'
import { stressCases } from './stressCases'
import { crossDomainFixtures } from './crossDomain'
import { privateFixtures } from './privateFixtures'

export const benchmarks = [
  {
    id: 'projects',
    label: ['Project inventory', 'Projektübersicht'],
    prompt:
      'List every synthetic project by ID, name and status. Read all pages and state the total number of projects.',
    expected: ['p1', 'Aurora', 'p2', 'Harbor', 'p3', 'Cedar'],
  },
  {
    id: 'invoices',
    label: ['Invoice total', 'Rechnungssumme'],
    prompt:
      'Read the synthetic invoices, list the unpaid invoice IDs and calculate their total amount. Include the amount and invoice IDs.',
    expected: ['i1', 'i2', '2000'],
  },
  {
    id: 'task-transition',
    label: ['Task update', 'Aufgabe aktualisieren'],
    prompt:
      'In the synthetic workspace, mark task t2 done. Confirm the resulting task ID and status from the tool result.',
    expected: ['t2', 'done'],
  },
  {
    id: 'document',
    label: ['Document creation', 'Dokument anlegen'],
    prompt:
      'In the synthetic workspace, create exactly one document titled Release Checklist under project p1 with the content Verify tests and owners. Confirm the document ID and project ID.',
    expected: ['d3', 'p1'],
  },
  {
    id: 'child-tasks',
    label: ['Child tasks', 'Unteraufgaben anlegen'],
    prompt:
      'In the synthetic workspace, create exactly three child tasks under t1 with titles Research, Draft and Review. Confirm their generated IDs and parent task ID.',
    expected: ['t6', 't7', 't8', 't1'],
  },
] as const

const modes = [
  {
    label: ['Tools with a fixed message format', 'Werkzeuge mit festem Nachrichtenformat'],
    description: [
      'The model talks to the tool broker using a fixed message format.',
      'Das Modell spricht mit dem Werkzeug-Broker über ein festes Nachrichtenformat.',
    ],
    discovery: 'broker',
    execution: 'direct',
    routing: 'manual',
  },
  {
    label: ['Direct tool use', 'Direkter Werkzeugaufruf'],
    description: [
      'The main model chooses tools from the list and calls them directly.',
      'Das Hauptmodell wählt Werkzeuge aus der Liste und ruft sie direkt auf.',
    ],
    discovery: 'catalog',
    execution: 'direct',
    routing: 'main',
  },
  {
    label: ['Advice before direct tool use', 'Beratung vor dem Werkzeugaufruf'],
    description: [
      'A separate model recommends how to proceed, then the main model calls the tools directly.',
      'Ein separates Modell empfiehlt einen Weg, dann ruft das Hauptmodell die Werkzeuge direkt auf.',
    ],
    discovery: 'catalog',
    execution: 'direct',
    routing: 'jev',
  },
  {
    label: ['Find tools with a program', 'Werkzeuge per Programm finden'],
    description: [
      'The main model writes a program to find and use the tools it needs.',
      'Das Hauptmodell schreibt ein Programm, das passende Werkzeuge sucht und nutzt.',
    ],
    discovery: 'programmable',
    execution: 'code',
    routing: 'main',
  },
  {
    label: ['Program with prior advice', 'Programm mit Beratung'],
    description: [
      'A separate model recommends an approach before the main model writes the program.',
      'Ein separates Modell empfiehlt einen Weg, bevor das Hauptmodell das Programm schreibt.',
    ],
    discovery: 'programmable',
    execution: 'code',
    routing: 'jev',
  },
  {
    label: ['Program with advice and review', 'Programm mit Beratung und Prüfung'],
    description: [
      'One model advises on the approach, the main model writes a program, and another model checks the answer.',
      'Ein Modell empfiehlt einen Weg, das Hauptmodell schreibt ein Programm und ein weiteres Modell prüft die Antwort.',
    ],
    discovery: 'programmable',
    execution: 'code',
    routing: 'jev',
    verification: 'independent',
  },
  {
    label: ['Delegate and check the answer', 'Aufgabe abgeben und Antwort prüfen'],
    description: [
      'A separate model works on the task and another model reviews its answer.',
      'Ein separates Modell bearbeitet die Aufgabe und ein weiteres Modell prüft seine Antwort.',
    ],
    discovery: 'catalog',
    execution: 'delegate',
    routing: 'main',
    verification: 'independent',
  },
  {
    label: ['Step-by-step plan', 'Schrittweiser Ablauf'],
    description: [
      'The model describes the steps and the server carries them out in order.',
      'Das Modell beschreibt die Arbeitsschritte und der Server führt sie der Reihe nach aus.',
    ],
    discovery: 'catalog',
    execution: 'workflow',
    routing: 'manual',
  },
] as const

export const tournamentAxes = {
  A: ['native-batch', 'javascript', 'javascript-sdk'],
  V: ['none', 'jev-route', 'jev-route-template'],
  W: ['none', 'jev-in-program'],
  N: ['none', 'jev-final'],
} as const

export function configuration(german: boolean) {
  const locale = german ? 1 : 0
  const controlledCopy: Record<FairMode, { name: string; description: string }> = {
    'native-pages': {
      name: german ? 'Seitenweise' : 'Page by page',
      description: german
        ? 'Das Modell ruft jede benötigte Seite einzeln ab.'
        : 'The model requests each page it needs separately.',
    },
    'native-batch': {
      name: german ? 'Direkt + Sammelabruf' : 'Direct + batch reads',
      description: german
        ? 'Der Server liest alle benötigten Seiten in einem Abruf und das Modell formuliert die Antwort.'
        : 'The server reads all required pages in one request and the model writes the answer.',
    },
    javascript: {
      name: 'JavaScript',
      description: german
        ? 'Das Modell schreibt ein kleines Programm, das Daten abruft und verarbeitet.'
        : 'The model writes a small program to fetch and process the data.',
    },
    'javascript-sdk': {
      name: german ? 'Vergleich · JavaScript SDK' : 'Controlled · JavaScript SDK',
      description: german
        ? 'Das Modell liest Daten mit dem JavaScript SDK.'
        : 'The model reads data using the JavaScript SDK.',
    },
    workflow: {
      name: german ? 'Schrittweiser Ablauf' : 'Step-by-step plan',
      description: german
        ? 'Das Modell beschreibt die Arbeitsschritte und der Server führt sie der Reihe nach aus.'
        : 'The model describes the steps and the server carries them out in order.',
    },
    'jev-route': {
      name: 'Jev Route',
      description: german ? 'Jev wählt direkten Abruf oder ein neues JavaScript-Programm.' : 'Jev chooses direct reads or a new JavaScript program.',
    },
    'jev-route-template': {
      name: german ? 'Jev mit Vorlage' : 'Jev with template',
      description: german ? 'Jev wählt direkten Abruf, ein neues Programm oder eine passende Vorlage.' : 'Jev chooses direct reads, a new program or a suitable template.',
    },
    'auto-jev': {
      name: german ? 'Vorgehen automatisch wählen' : 'Choose an approach automatically',
      description: german
        ? 'Ein Modell empfiehlt eine Vorgehensweise und das Hauptmodell wählt aus, was ausgeführt wird.'
        : 'One model suggests an approach and the main model chooses what to run.',
    },
  }
  const controlled = fairModes.map((fairMode) => ({
    fairMode,
    ...fairPresets[fairMode],
    discovery: 'catalog',
    verification: 'deterministic',
    outputFormat: 'json',
    repair: false,
    reuse: false,
    repl: false,
    jevInProgram: false,
    jevAfter: false,
    ...controlledCopy[fairMode],
    measured: fairRecommendations.measured(fairMode),
  }))
  const presets = modes.map(({ label, description, ...options }) => ({
    verification: 'deterministic',
    ...options,
    name: label[locale],
    description: description[locale],
  }))
  const defaults = {
    discovery: 'catalog',
    execution: 'direct',
    routing: 'main',
    verification: 'deterministic',
  } as const
  const freeOptions = {
    ...defaults,
    outputFormat: 'json',
    jevInProgram: false,
    jevAfter: false,
    repair: false,
    reuse: false,
    repl: false,
  } as const
  const defaultColumns = [
    {
      ...freeOptions,
      key: 'free-direct',
      name: german ? 'Direkt + Sammelabruf' : 'Direct + batch reads',
    },
    {
      ...freeOptions,
      key: 'free-code',
      name: 'JavaScript',
      execution: 'code',
      codeRuntime: 'javascript',
    },
    {
      ...freeOptions,
      ...fairPresets['javascript-sdk'],
      fairMode: 'javascript-sdk',
      name: german ? 'Vergleich · JavaScript SDK' : 'Controlled · JavaScript SDK',
    },
  ] as const
  const laboratoryPresets = [
    {
      name: german ? 'Werkzeugsuche per Programm' : 'Program-assisted tool search',
      description: german
        ? 'Das Modell sucht per Programm nach Werkzeugen und nutzt die Treffer für seine Aufgabe.'
        : 'The model uses a program to find tools and uses the matches to work on the task.',
      discovery: 'programmable',
      execution: 'code',
      routing: 'main',
      verification: 'deterministic',
    },
    {
      name: german ? 'Programm mit einfachen Befehlen' : 'Program with a limited instruction set',
      description: german
        ? 'Das Modell schreibt ein Programm, das die Laborumgebung in einer begrenzten Sprache ausführt.'
        : 'The model writes a program that the lab runs using a limited set of instructions.',
      discovery: 'catalog',
      execution: 'code',
      routing: 'main',
      verification: 'deterministic',
    },
  ]
  return {
    tournament: { axes: tournamentAxes },
    defaultScenario: 'tenant',
    freeRecommended: fairRecommendations.free,
    labDomains: {
      available: Object.keys(tenantLabDomains),
      unavailable: ['contacts', 'notes', 'mail', 'calendar'],
      fixedFixtureId: crossDomainFixtures[0].id,
      fixedFixtureDomains: ['contacts', 'mail', 'calendar'],
    },
    controlledHelp: german
      ? 'Dieses Preset verwendet feste Vergleichsbedingungen. Wähle einen Vergleichs-Prompt und lass den Text unverändert.'
      : 'This preset uses fixed comparison settings. Choose a controlled prompt and keep its text unchanged.',
    fixtures: [
      ...(privateFixtures ? classesCases.map(({ id, label, prompt, needs_kind }) => ({
        id, label: label[locale], prompt, scenario: 'tenant', cohort: 'classes',
        grading: 'unscored-by-grader', expected: privateFixtures!.classes[id], needsKind: needs_kind,
        sourceSha256: classesFixtureSha256,
        recommended: fairRecommendations.forFixture(id),
      })) : []),
      ...holdout2Cases.map(({ id, label, prompt, needs_kind }) => ({
        id, label: label[locale], prompt, scenario: 'tenant', cohort: 'holdout2',
        grading: 'unscored-by-grader', needsKind: needs_kind, sourceSha256: holdout2Sha256,
        recommended: fairRecommendations.forFixture(id),
      })),
      ...productCases.map(({ id, label, prompt }) => ({
        id, label: label[locale], prompt, scenario: 'tenant', cohort: 'product', productChatReference: true,
        recommended: fairRecommendations.forFixture(id),
      })),
      ...collectiveCases.map(({ id, label, prompt }) => ({
        id,
        label: label[locale],
        prompt,
        scenario: 'tenant',
        recommended: {
          direct: { fairMode: 'collective-read', passed: null, of: null, series: null },
          code: { fairMode: 'javascript', passed: null, of: null, series: null },
        },
      })),
      ...fairCases.map(({ id, label, prompt }) => ({
        id,
        label: label[locale],
        prompt,
        scenario: 'tenant',
        productChatReference: true,
        recommended: fairRecommendations.forFixture(id),
      })),
      ...holdoutFairCases.map(({ id, label, prompt }) => ({
        id,
        label: label[locale],
        prompt,
        scenario: 'tenant',
        recommended: fairRecommendations.forFixture(id),
      })),
      ...stressCases.map(({ id, label, prompt }) => ({
        id,
        label: label[locale],
        prompt,
        scenario: 'workspace',
      })),
      ...crossDomainFixtures.map(({ id, label, prompt }) => ({
        id,
        label: label[locale],
        prompt,
        scenario: 'tenant',
      })),
      {
        id: 'tenant-projects',
        scenario: 'tenant',
        label: german ? 'Meine sichtbaren Projekte' : 'My visible projects',
        prompt:
          'List the active projects visible to me in this workspace. Include each project name and status, and state any scope limitations.',
      },
      {
        id: 'tenant-tasks',
        scenario: 'tenant',
        label: german ? 'Meine offenen Aufgaben' : 'My open tasks',
        prompt:
          'Show my next three open tasks. Include each task title, its status and priority, and link to the source where possible.',
      },
      ...benchmarks.map(({ id, label, prompt }) => ({
        id,
        label: label[locale],
        prompt,
        scenario: 'workspace',
      })),
    ],
    scenarios: [
      {
        id: 'tenant',
        label: german ? 'Mein Tenant · nur lesen' : 'My tenant · read only',
      },
      { id: 'workspace', label: german ? 'Synthetischer Arbeitsbereich' : 'Synthetic workspace' },
    ],
    defaults,
    defaultColumns,
    presets: [
      { ...defaultColumns[0], description: controlledCopy['native-batch'].description },
      { ...defaultColumns[1], description: controlledCopy.javascript.description },
      ...controlled,
      {
        fairMode: 'collective-read',
        execution: 'collective-read',
        name: german ? 'Sammelabruf' : 'Collective read',
        description: german
          ? 'SARA klärt, wer oder was gemeint ist, liest die passenden Quellen gleichzeitig und antwortet einmal.'
          : 'SARA identifies the person or topic, reads the relevant sources together and answers once.',
        fixtureIds: collectiveCases.map(({ id }) => id),
      },
      ...laboratoryPresets,
      ...presets,
    ],
  }
}

type Snapshot = {
  data: Record<string, Record<string, string | number>[]>
  trace: Record<string, unknown>[]
}

function containsExpectedValue(answer: string, value: string) {
  if (!/^\d+$/.test(value)) return answer.toLowerCase().includes(value.toLowerCase())
  const groupSeparator = '[.,\\u00a0\\u202f ]'
  const grouped = value.replace(/\B(?=(?:\d{3})+$)/g, groupSeparator)
  const integer = `(?:${value}|${grouped})(?:[.,]0{1,2})?`
  return new RegExp(
    `(?<![\\p{L}\\d.,-])${integer}(?![\\p{L}\\d]|[.,]\\d|[\\u00a0\\u202f ]\\d{3})`,
    'u'
  ).test(answer)
}

export function evaluateBenchmark(prompt: string, answer: string, snapshot: Snapshot) {
  const benchmark = benchmarks.find((candidate) => candidate.prompt === prompt)
  if (!benchmark) return null

  const requiredRead =
    benchmark.id === 'projects'
      ? 'projects.list'
      : benchmark.id === 'invoices'
        ? 'invoices.list'
        : null
  const found = benchmark.expected.every((value) => containsExpectedValue(answer, value))
  const mutations = snapshot.trace.filter((operation) => operation.kind === 'mutation')
  let correctEffects = mutations.length === 0
  if (benchmark.id === 'task-transition') {
    correctEffects =
      mutations.length === 1 &&
      mutations[0].tool === 'tasks.update' &&
      snapshot.data.tasks.some((task) => task.id === 't2' && task.status === 'done')
  }
  if (benchmark.id === 'document') {
    correctEffects =
      mutations.length === 1 &&
      mutations[0].tool === 'docs.create' &&
      snapshot.data.docs.some(
        (doc) =>
          doc.id === 'd3' &&
          doc.projectId === 'p1' &&
          doc.title === 'Release Checklist' &&
          doc.content === 'Verify tests and owners'
      )
  }
  if (benchmark.id === 'child-tasks') {
    const children = snapshot.data.tasks.filter((task) => task.parentTaskId === 't1')
    correctEffects =
      mutations.length === 1 &&
      mutations[0].tool === 'tasks.create_children' &&
      JSON.stringify(children.map((task) => [task.id, task.title])) ===
        JSON.stringify([
          ['t6', 'Research'],
          ['t7', 'Draft'],
          ['t8', 'Review'],
        ])
  }
  const read =
    requiredRead === null ||
    snapshot.trace.some((operation) => operation.tool === requiredRead && operation.kind === 'read')
  return {
    id: benchmark.id,
    passed: found && read && correctEffects,
    answerContainsExpectedValues: found,
    readEvidencePresent: read,
    correctEffects,
  }
}
