/**
 * What the waiting stage draws, derived from the runtime events of one turn.
 *
 * Only backend-reported primary events count. Nothing here runs on a clock, names a future step or
 * reads model-written text: a step is an icon and a system word for its kind, plus the same
 * translated system sentence the dots row resolves from tool and area.
 */

import { isInternalChatSourceProvider, normalizeLegacyToolName } from '@sara/contracts'

import type { IconName } from '@/design-system'

import {
  collapseRuntimeEvents,
  latestRuntimeEvent,
  runtimeStepIdentity,
  TERMINAL_RUNTIME_PHASES,
  type ChatRuntimeEventView,
} from '../../../model/runtime-event'

/** The answer step, when it is the newest reported one: then SARA writes. */
export function answerStep(events: readonly ChatRuntimeEventView[]): ChatRuntimeEventView | null {
  const { current } = stageSteps(events, false)
  return current && current.phase !== 'errored' && stageKind(current) === 'answer' ? current : null
}

/** The newest icons in the bar. The number beside them counts every step, the list shows every step. */
export const STAGE_STACK_VISIBLE = 5

export interface StageSteps {
  /** The collapsed step of the newest event, whatever its phase. */
  current: ChatRuntimeEventView | null
  /** The step on the orbit. Null between steps and while the model thinks. */
  running: ChatRuntimeEventView | null
  /** Every reported step of the turn, in the run's order, the running one included. */
  steps: ChatRuntimeEventView[]
}

export function stageSteps(events: readonly ChatRuntimeEventView[], thinking: boolean): StageSteps {
  const primary = events.filter((event) => event.presentationScope === 'primary')
  const steps = collapseRuntimeEvents(primary)
  const latest = latestRuntimeEvent(primary)
  const latestIdentity = latest ? runtimeStepIdentity(latest) : null
  const current = steps.find((step) => runtimeStepIdentity(step) === latestIdentity) ?? null
  const running =
    !thinking && current && !TERMINAL_RUNTIME_PHASES.has(current.phase) ? current : null
  return { current, running, steps }
}

/** What a step works on. The label of a kind is `chat.stage.kind.<kind>`. */
const KIND_ICON = {
  mail: 'entity.email',
  calendar: 'entity.event',
  contact: 'entity.contact',
  company: 'entity.company',
  task: 'entity.task',
  note: 'entity.note',
  file: 'entity.file',
  result: 'entity.file',
  initiative: 'entity.initiative',
  project: 'entity.project',
  board: 'navigation.views',
  knowledge: 'navigation.knowledge',
  memory: 'navigation.history',
  conversation: 'entity.thread',
  sources: 'navigation.knowledgeBase',
  web: 'field.website',
  research: 'action.search',
  data: 'action.search',
  help: 'navigation.help',
  activity: 'navigation.activity',
  overview: 'navigation.start',
  state: 'navigation.start',
  background: 'entity.automation',
  routine: 'entity.workflow',
  connector: 'navigation.plugin',
  abilities: 'navigation.help',
  topics: 'navigation.learnings',
  calculation: 'field.computed',
  answer: 'action.edit',
  model: 'entity.aiModel',
  step: 'entity.aiModel',
} as const satisfies Record<string, IconName>

export type StageKind = keyof typeof KIND_ICON

/** The area Core puts into `chat.workspaceRead.<area>.<mode>`. */
const AREA_KIND: Readonly<Record<string, StageKind>> = {
  email: 'mail',
  calendar: 'calendar',
  contact: 'contact',
  task: 'task',
  note: 'note',
  document: 'file',
  company: 'company',
  initiative: 'initiative',
  project: 'project',
  chat: 'conversation',
  knowledge: 'knowledge',
  product_help: 'help',
  activity: 'activity',
  board: 'board',
  lagebild: 'overview',
  current_state: 'state',
  web: 'web',
  my_background_work: 'background',
  routine: 'routine',
  connector: 'connector',
}

/** First match wins. Matched against identifiers of the runtime, never against screen text. */
const IDENTIFIER_KIND: ReadonlyArray<readonly [RegExp, StageKind]> = [
  [/^chat_context_history/u, 'conversation'],
  [/^chat_context_memory/u, 'memory'],
  [/^chat_context_knowledge/u, 'knowledge'],
  [/^chat_context/u, 'sources'],
  [/^chat_model/u, 'model'],
  [/^chat_(message_create|direct_reply|reply)/u, 'answer'],
  [/^chat_upload/u, 'file'],
  [/^chat_background|^employee_hidden_work|^helper_run/u, 'background'],
  [/^crm_|contact/u, 'contact'],
  [/mail/u, 'mail'],
  [/calendar|meeting/u, 'calendar'],
  [/^company/u, 'company'],
  [/^initiative/u, 'initiative'],
  [/^project/u, 'project'],
  [/^board/u, 'board'],
  [/^task/u, 'task'],
  [/^note/u, 'note'],
  [/artifact|presentation/u, 'result'],
  [/research|^evidence_/u, 'research'],
  [/^knowledge/u, 'knowledge'],
  [/^web(_|$)/u, 'web'],
  [/^(document|asset|file)/u, 'file'],
  [/^routine/u, 'routine'],
  [/capabilities$|operations_list$/u, 'abilities'],
  [/^uconnector|^connected_change/u, 'connector'],
  [/^connected_|^workspace_read$|^source_summary/u, 'data'],
  [/^my_topics/u, 'topics'],
  [/^calculate/u, 'calculation'],
]

function kindOfIdentifier(identifier: string | null | undefined): StageKind | null {
  if (!identifier) return null
  return IDENTIFIER_KIND.find(([pattern]) => pattern.test(identifier))?.[1] ?? null
}

/**
 * The kind of a step, read from what the event carries: the read area, the record type of a
 * connector call, the capability of a verified source, the tool name. `step` when none says more.
 */
export function stageKind(event: ChatRuntimeEventView): StageKind {
  const readKey = event.params.workspace_read_key
  const area = typeof readKey === 'string' ? readKey.split('.')[2] : undefined
  if (area && Object.hasOwn(AREA_KIND, area)) return AREA_KIND[area]

  const tool = event.toolName ? normalizeLegacyToolName(event.toolName) : null
  const byTool = kindOfIdentifier(tool)
  if (byTool === 'connector') {
    // `uconnector:query_records:contacts`: the third part names the record type.
    return kindOfIdentifier(event.progressKey?.split(':')[2]) ?? 'connector'
  }
  if (byTool === 'data' && event.source) {
    if (!isInternalChatSourceProvider(event.source.provider)) return 'connector'
    // `sara.document.retrieval`, `sara.web.research`: the second part names the area.
    return kindOfIdentifier(event.source.capabilityId?.split('.')[1]) ?? 'data'
  }
  return byTool ?? 'step'
}

/** Kinds that share the two generic pictures: searched (the lens), or one thing opened. */
export const READ_AREAS = [
  'state', 'conversation', 'task', 'calendar', 'note', 'file', 'company', 'web', 'initiative',
] as const
export type ReadArea = (typeof READ_AREAS)[number]

/** The kinds of work that have a moving picture of their own. The label is `chat.stage.scene.<name>`. */
export type StageSceneName =
  | 'thinking'
  | 'sources'
  | 'knowledge'
  | 'contact'
  | 'contactCreate'
  | 'mailSearch'
  | 'mailRead'
  | `${ReadArea}Search`
  | `${ReadArea}Read`

/** Tools that read: a tool of the same kind that changes something keeps its icon. */
const READ_TOOL = /(_lookup_one|_lookup_many|_read|_find|_search|_search_text|_list|_browse)$/u
const READS_ONE = /(_lookup_one|_read|_browse)$/u

/** Initiatives, projects and boards are one thing to the reader. */
function readArea(kind: StageKind): ReadArea | null {
  if (kind === 'project' || kind === 'board') return 'initiative'
  return (READ_AREAS as readonly StageKind[]).includes(kind) ? (kind as ReadArea) : null
}

/** The picture of a step, or null when its kind only has an icon. Reading one thing is `detail`. */
export function stageScene(
  event: ChatRuntimeEventView
): Exclude<StageSceneName, 'thinking'> | null {
  const readKey = event.params.workspace_read_key
  const detail = typeof readKey === 'string' && readKey.endsWith('.detail')
  const kind = stageKind(event)
  switch (kind) {
    case 'sources':
      return 'sources'
    case 'knowledge':
    case 'memory':
      return 'knowledge'
    case 'contact':
      return /create/u.test(event.toolName ?? '') ? 'contactCreate' : 'contact'
    case 'mail':
      return detail ? 'mailRead' : 'mailSearch'
  }
  const area = readArea(kind)
  if (!area) return null
  const tool = event.toolName ? normalizeLegacyToolName(event.toolName) : ''
  if (typeof readKey === 'string') return detail ? `${area}Read` : `${area}Search`
  if (!READ_TOOL.test(tool)) return null
  return READS_ONE.test(tool) ? `${area}Read` : `${area}Search`
}

export function stageIcon(kind: StageKind): IconName {
  return KIND_ICON[kind]
}

/** `m:ss`, or `h:mm:ss` from one hour on. */
export function formatStageElapsed(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = String(total % 60).padStart(2, '0')
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`
}
