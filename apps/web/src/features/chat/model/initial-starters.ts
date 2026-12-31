import type { InitialBriefingStarters } from '@/lib/api/briefing'
import type { ActiveWorkspaceCookie } from '@/lib/active-workspace'

/** Server-verified saved content may paint during client auth hydration, never across scopes. */
export function matchingInitialStarters(
  initial: InitialBriefingStarters | null | undefined,
  actorId: string | null,
  tenantId: string | null,
  authLoading: boolean,
  workspaceHint: ActiveWorkspaceCookie | null
): InitialBriefingStarters | null {
  if (!initial || (!actorId && !authLoading)) return null
  if (actorId && actorId !== initial.actorId) return null
  if (tenantId && tenantId !== initial.tenantId) return null
  if (workspaceHint && (workspaceHint.userId !== initial.actorId || workspaceHint.tenantId !== initial.tenantId)) return null
  return initial
}

/** Core names its fixed questions by key. Anything else, such as a question about a stored fact, keeps its text. */
const QUESTION_KEYS = {
  today: 'entry.questions.today',
  important: 'entry.questions.important',
  stillToday: 'entry.questions.stillToday',
  openToday: 'entry.questions.openToday',
  leftOpen: 'entry.questions.leftOpen',
  tomorrow: 'entry.questions.tomorrow',
} as const
type QuestionKey = (typeof QUESTION_KEYS)[keyof typeof QUESTION_KEYS]

export function localizedStarters<T extends { text: string; text_key?: string }>(
  starters: readonly T[], t: (key: QuestionKey) => string
): T[] {
  return starters.map(starter => starter.text_key && Object.hasOwn(QUESTION_KEYS, starter.text_key)
    ? { ...starter, text: t(QUESTION_KEYS[starter.text_key as keyof typeof QUESTION_KEYS]) } : starter)
}
