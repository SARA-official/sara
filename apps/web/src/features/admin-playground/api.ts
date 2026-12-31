import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

export type Result = {
  status: string
  answer: string
  trace?: unknown[]
  durationMs?: number
  coverage?: { returned: number; total: number | null } | null
  readCoverage?: {
    tool: string
    scope: { query: string; status: string | null; assignee: string | null; fixture?: string }
    pages: number
    rows: number
    complete: boolean
    total: number | null
  }[]
  effects?: unknown[]
  verification?: unknown
  modelJudgment?: { outcome: 'pass' | 'fail' | 'uncertain' | null; rationale?: string }
  benchmark?: {
    first_try_pass?: boolean | null
    repaired_pass?: boolean | null
    final_fail?: boolean | null
    outcome?: {
      answerContentCorrect?: boolean | null
      answerFormatCorrect?: boolean | null
      sourceCoverage?: boolean | null
    } | null
  }
  effective?: unknown
  requested?: unknown
  measurements?: {
    inputTokens: number | null
    outputTokens: number | null
    costUsd: number | null
    estimatedCostUsd?: number | null
    modelCalls: number | null
    toolCalls: number | null
    db_wire?: number | null
    db_total?: number | null
    db_counter_reason?: string | null
  }
  modelAttempts?: { purpose?: string; provider?: string | null; model?: string | null }[]
  evidence?: unknown[]
  routingAdvice?: unknown
  program?: { code: string; prepare?: string; question?: string }
}
export type RunStatus = {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  result?: Result
  createdAt?: number | null
  input?: Record<string, unknown>
  error?: string
}

export async function request<T>(path: string, locale: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers)
  headers.set('Accept-Language', locale)
  const response = await authFetch(`${getApiBaseUrl()}${path}`, {
    cache: 'no-store',
    ...init,
    headers,
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(
      typeof body?.error === 'string' ? body.error : `${response.status} ${response.statusText}`
    )
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export type LeaderboardRow = {
  series: string; block: string; questionType: string | null; preset: string | null
  strategy: string | null; model: string | null; options: Record<string, unknown> | null
  build: string | null; date: string; runs: number
  passed: number | null; firstPass: number | null; repairedPass: number | null; finalFail: number | null
  infrastructureInvalid: number | null; medianDurationMs: number | null; medianTokens: number | null
  medianCostUsd: number | null; medianDbWire: number | null; medianDbTotal: number | null
  missing: Record<string, string>; classified: Record<string, number>; costBasis: string[]
}
export type LeaderboardSummary = LeaderboardRow & { questions: LeaderboardRow[]; builds: string[]; optionValues: Record<string, unknown>[] }
export type LeaderboardData = { generatedAt: string; rows: LeaderboardRow[]; summaries: LeaderboardSummary[] }
export const getLeaderboard = (locale: string) =>
  request<LeaderboardData>('/api/admin/playground/leaderboard', locale)
