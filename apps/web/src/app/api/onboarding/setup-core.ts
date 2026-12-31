import { NextRequest, NextResponse } from 'next/server'
import { normalizeBrowserLocale } from '@/i18n/config'
import { resolveCoreApiBases } from '@/app/api/_core-proxy'

const setupPath = '/api/onboarding/setup'
const setupCookie = 'sara_welcome_setup'
const coreRequest = new NextRequest('http://127.0.0.1')

function setupCoreUrl() {
  const [base] = resolveCoreApiBases(coreRequest)
  return new URL(setupPath, base)
}

export async function readWelcomeSetupAvailability(): Promise<'open' | 'closed' | 'unavailable'> {
  try {
    const response = await fetch(setupCoreUrl(), { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000) })
    const body = await response.json()
    if (response.status === 404 && body?.error?.code === 'FOSS_SETUP_UNAVAILABLE') return 'closed'
    if (response.ok && body?.data?.eligible === true && body?.data?.state?.step === 'setup-waiting') return 'open'
    return 'unavailable'
  } catch {
    return 'unavailable'
  }
}

function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get('origin')
  if (!origin || request.headers.get('sec-fetch-site') === 'cross-site') return false
  try {
    const url = new URL(origin)
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.host === (request.headers.get('host') ?? request.nextUrl.host)
  } catch {
    return false
  }
}

function setupError(code: string, status: number) {
  return NextResponse.json({ error: { code } }, { status, headers: { 'cache-control': 'no-store' } })
}

function setupRedirect(cookie?: string, problem: 'retry' | 'registration-open' = 'retry') {
  const headers = new Headers({
    location: cookie ? '/welcome' : `/welcome?setup=${problem}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  if (cookie) headers.set('set-cookie', cookie)
  return new NextResponse(null, { status: 303, headers })
}

async function exchangeLaunchForm(request: NextRequest) {
  if (process.env.SARA_DEPLOYMENT_MODE !== 'foss' ||
      ['demo', 'production', 'prod'].includes(process.env.SARA_RUNTIME_ENVIRONMENT ?? '')) {
    return setupError('FOSS_SETUP_UNAVAILABLE', 404)
  }
  try {
    const publicUrl = new URL(process.env.PUBLIC_URL ?? '')
    const origin = request.headers.get('origin')
    const mode = request.headers.get('sec-fetch-mode')
    const destination = request.headers.get('sec-fetch-dest')
    const site = request.headers.get('sec-fetch-site')
    if (publicUrl.href !== `${publicUrl.origin}/` ||
        (publicUrl.protocol !== 'https:' &&
         !(publicUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname))) ||
        request.headers.get('host') !== publicUrl.host || request.nextUrl.search ||
        (origin !== 'null' && origin !== publicUrl.origin) ||
        (mode !== null && mode !== 'navigate') ||
        (destination !== null && destination !== 'document') ||
        (site !== null && !['cross-site', 'same-origin', 'none'].includes(site))) return setupRedirect()

    const form = await request.formData()
    const values = form.getAll('token')
    const token = values[0]
    if ([...form.keys()].length !== 1 || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) {
      return setupRedirect()
    }

    const response = await fetch(setupCoreUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: publicUrl.origin, 'x-forwarded-for': 'unknown' },
      body: JSON.stringify({
        type: 'authorize-setup', token,
        locale: normalizeBrowserLocale(request.headers.get('accept-language')) ?? undefined,
      }),
      cache: 'no-store',
      redirect: 'error',
      signal: request.signal,
    })
    if (!response.ok) {
      const failure = await response.json().catch(() => undefined) as { error?: { code?: string } } | undefined
      return setupRedirect(undefined, failure?.error?.code === 'FOSS_SETUP_PUBLIC_SIGNUP_OPEN' ? 'registration-open' : 'retry')
    }
    return setupRedirect(response.headers.getSetCookie().find(cookie => cookie.startsWith(`${setupCookie}=`)))
  } catch {
    return setupRedirect()
  }
}

export async function proxyWelcomeSetup(request: NextRequest): Promise<NextResponse> {
  const isPost = request.method === 'POST'
  if (isPost && request.headers.get('content-type')?.toLowerCase() === 'application/x-www-form-urlencoded') {
    return exchangeLaunchForm(request)
  }
  if (isPost && !sameOrigin(request)) {
    return setupError('UNAUTHORIZED', 403)
  }

  const headers = new Headers({ 'x-forwarded-for': 'unknown' })
  const session = request.cookies.get(setupCookie)?.value
  if (session) headers.set('cookie', `${setupCookie}=${encodeURIComponent(session)}`)
  if (isPost) {
    headers.set('content-type', 'application/json')
    headers.set('origin', request.headers.get('origin')!)
    headers.set('x-forwarded-host', request.headers.get('host') ?? request.nextUrl.host)
  }

  try {
    const command = isPost ? await request.json() : undefined
    if (command?.type === 'authorize-setup') return setupError('UNAUTHORIZED', 403)
    const response = await fetch(setupCoreUrl(), {
      method: request.method,
      headers,
      body: isPost ? JSON.stringify(command) : undefined,
      cache: 'no-store',
      redirect: 'error',
      signal: request.signal,
    })
    const responseHeaders = new Headers({ 'cache-control': 'no-store' })
    const contentType = response.headers.get('content-type')
    if (contentType) responseHeaders.set('content-type', contentType)
    for (const cookie of response.headers.getSetCookie()) {
      if (cookie.startsWith(`${setupCookie}=`)) responseHeaders.append('set-cookie', cookie)
    }
    return new NextResponse(response.body, { status: response.status, headers: responseHeaders })
  } catch {
    return setupError('WELCOME_STATE_UNAVAILABLE', 502)
  }
}
