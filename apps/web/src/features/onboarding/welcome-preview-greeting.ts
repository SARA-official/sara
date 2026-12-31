import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthenticatedSession } from '@/lib/auth-utils'
import type { WelcomeEffort, WelcomeLocale, WelcomeModel } from './model'
import { welcomeCore } from './welcome-saas-chat'

interface PreviewWorkspaceModels {
  workspaceId: string
  models: WelcomeModel[]
  effectiveModelId?: string
  budgetUsd?: string
  remainingBudgetUsd: number | null
}

export async function readPreviewWorkspaceModels(signal: AbortSignal): Promise<PreviewWorkspaceModels> {
  const response = await welcomeCore('/api/onboarding/preview/models', signal)
  if (!response.ok) throw new Error('WELCOME_STATE_UNAVAILABLE')
  const { data } = await response.json() as { data: PreviewWorkspaceModels }
  return data
}

export async function requestPreviewGreeting(workspaceId: string, input: {
  mode: 'saas' | 'foss'
  locale: WelcomeLocale
  name: string
  model: string
  effort?: WelcomeEffort
  requestId: string
}, signal: AbortSignal) {
  const session = await getAuthenticatedSession()
  signal.throwIfAborted()
  if (!session) return { error: 'permission' } as const
  const active = getActiveWorkspaceId(session.user.id)
  if (active && active !== workspaceId) return { error: 'permission' } as const

  // Pin the workspace read at the beginning of this run. Core checks that this
  // authenticated subject is still a member before admitting the model call.
  const response = await fetch(`${getApiBaseUrl()}/api/onboarding/preview/greeting`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`, 'content-type': 'application/json', 'x-sara-tenant-id': workspaceId,
    },
    body: JSON.stringify(input),
    signal,
    cache: 'no-store',
  })
  const payload = await response.json().catch(() => undefined) as {
    data?: { turnId: string; content: string; model: string }
    error?: { code: string }
  } | undefined
  signal.throwIfAborted()
  const activeAfter = getActiveWorkspaceId(session.user.id)
  if (activeAfter !== active) return { error: 'permission' } as const
  if (response.ok && payload?.data) return payload.data
  switch (payload?.error?.code) {
    case 'AI_BUDGET_EXCEEDED': return { error: 'budget' } as const
    case 'ONBOARDING_PREVIEW_GREETING_UNCONFIRMED': return { error: 'unconfirmed' } as const
    case 'ONBOARDING_PREVIEW_MODEL_UNAVAILABLE': return { error: 'model' } as const
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) return { error: 'permission' } as const
  if (payload?.error?.code === 'ONBOARDING_PREVIEW_PROVIDER_FAILED') return { error: 'provider' } as const
  return { error: 'unconfirmed' } as const
}
