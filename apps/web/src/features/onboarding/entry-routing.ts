import type { OnboardingDecisionMap, OnboardingFlowId } from '@sara/contracts/src/onboarding/flow'
import { getApiBaseUrl } from '@/lib/api-config'
import { ENTRY_PATHS } from '@/lib/entry-paths'

export const WELCOME_PATH = '/welcome'
export const WELCOME_DEFAULT_DESTINATION = '/today'
export const WELCOME_RESUME_PARAM = 'resume'

export type WelcomeProgress = 'not_started' | 'in_progress' | 'deferred' | 'completed'

export interface WelcomeAccess {
  eligible: boolean
  status: WelcomeProgress | null
  thread_id: string | null
  onboarding_locale: string | null
  has_deferred_steps?: boolean
  /** Core names the setup of this installation. */
  flow?: OnboardingFlowId
  can_manage_models?: boolean
  decisions?: OnboardingDecisionMap
  open_steps?: readonly string[]
  reminder_dismissed?: boolean
}

const ONBOARDING_STATE_PATH = '/api/onboarding/state'
const APP_ORIGIN = 'https://app.invalid'

function isAtPath(pathname: string, root: string): boolean {
  return pathname === root || pathname.startsWith(`${root}/`)
}

function parseAppPath(value: string | null | undefined): URL | undefined {
  if (!value?.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u0020\u007f]/u.test(value)) return

  try {
    const parsed = new URL(value, APP_ORIGIN)
    if (parsed.origin !== APP_ORIGIN || /%(?:2f|5c)/iu.test(parsed.pathname)) return

    const pathname = decodeURIComponent(parsed.pathname)
    if (/[\\\u0000-\u0020\u007f]/u.test(pathname)) return
    if (isAtPath(pathname, '/api') || isAtPath(pathname, '/_next')) return

    return parsed
  } catch {
    return
  }
}

function pathFromUrl(url: URL): string {
  return `${url.pathname}${url.search}${url.hash}`
}

/** A destination after leaving Welcome must land back inside the signed-in app. */
export function welcomeAppDestination(target?: string | null): string {
  const parsed = parseAppPath(target)
  if (!parsed || ENTRY_PATHS.some(root => isAtPath(decodeURIComponent(parsed.pathname), root))) {
    return WELCOME_DEFAULT_DESTINATION
  }
  return pathFromUrl(parsed)
}

export function welcomeResumeHref(returnUrl?: string | null): string {
  const destination = welcomeAppDestination(returnUrl)
  if (destination === WELCOME_DEFAULT_DESTINATION) return WELCOME_PATH
  return `${WELCOME_PATH}?${new URLSearchParams({ returnUrl: destination })}`
}

/** Opens the setup again at the first open step, including those skipped earlier. */
export function welcomeContinueHref(returnUrl: string): string {
  return `${WELCOME_PATH}?${new URLSearchParams({ [WELCOME_RESUME_PARAM]: '1', returnUrl: welcomeAppDestination(returnUrl) })}`
}

/** Preserve ordinary authenticated links and reserve automatic Welcome for active enrollment. */
export function resolveWelcomeLoginDestination(
  access: WelcomeAccess | null,
  returnUrl?: string | null,
): string {
  const requested = parseAppPath(returnUrl)
  const directWelcome = requested && decodeURIComponent(requested.pathname) === WELCOME_PATH
  if (directWelcome) {
    return access?.eligible ? welcomeResumeHref(requested.searchParams.get('returnUrl')) : WELCOME_DEFAULT_DESTINATION
  }
  if (access?.eligible && !access.has_deferred_steps && (access.status === 'not_started' || access.status === 'in_progress')) {
    return welcomeResumeHref(requested ? pathFromUrl(requested) : null)
  }
  return requested ? pathFromUrl(requested) : WELCOME_DEFAULT_DESTINATION
}

export function welcomeSignInHref(returnUrl?: string | null): string {
  return `/login?${new URLSearchParams({ returnUrl: welcomeResumeHref(returnUrl) })}`
}

/** The selected workspace travels through the authenticated client's existing workspace headers. */
export async function readWelcomeAccess(signal?: AbortSignal): Promise<WelcomeAccess> {
  const { authFetch } = await import('@/lib/auth-utils')
  const response = await authFetch(`${getApiBaseUrl()}${ONBOARDING_STATE_PATH}`, { cache: 'no-store', signal })
  if (!response.ok) throw new Error('WELCOME_STATE_UNAVAILABLE')
  const { data } = await response.json() as { data: WelcomeAccess }
  return data
}

/** Hides the card on Today. The setup itself stays reachable from the settings. */
export async function dismissWelcomeReminder(): Promise<void> {
  const { authFetch } = await import('@/lib/auth-utils')
  const response = await authFetch(`${getApiBaseUrl()}${ONBOARDING_STATE_PATH}`, {
    method: 'PATCH',
    body: JSON.stringify({ reminder_dismissed: true }),
  })
  if (!response.ok) throw new Error('WELCOME_STATE_UNAVAILABLE')
}
