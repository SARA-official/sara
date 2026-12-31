/**
 * The four outcomes the plugin host must keep apart, asserted on rendered output.
 *
 * "Nothing installed", "not loaded", "not wired" and "not permitted" are different facts, and only
 * the first means the list is genuinely empty. These tests read the rendered text rather than
 * checking that a prop was passed, because the failure this guards against is a page that renders
 * the same empty box for all four.
 *
 * Rendered through `NextIntlClientProvider` with the app's own `settings` catalogue (English and
 * German) so a regression that reintroduces a hardcoded string is caught the same way a missing
 * catalogue key would be: the text the test looks for simply would not be there.
 */

import { act, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'
import {
  invokePluginSurface,
  openPluginUiSession,
  PluginUiSessionError,
  type OpenedPluginUiSession,
} from '@/lib/api/plugin-ui-session'
import {
  PluginSurfaceHost,
  type PluginSurfaceDescriptor,
  type PluginSurfaceLoadState,
} from './PluginSurfaceHost'

vi.mock('@/lib/api/plugin-ui-session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/plugin-ui-session')>(
    '@/lib/api/plugin-ui-session'
  )
  return { ...actual, openPluginUiSession: vi.fn(), invokePluginSurface: vi.fn() }
})

/**
 * A synchronous stand-in for `MessageChannel`. The real one delivers on a later event-loop turn,
 * so assertions about "nothing arrived yet" needed a sleep and positive ones a polling wait — and
 * under a loaded full web run both could lose the race. Here a message posted on one port is
 * handled by the other port's `onmessage` before `postMessage` returns; what the host sends back
 * on `port1` is recorded on `port2` (the frame side the test holds).
 */
class FakePort {
  onmessage: ((event: MessageEvent) => void) | null = null
  other: FakePort | null = null
  closed = false
  readonly received: unknown[] = []
  #waiters: ((data: unknown) => void)[] = []

  postMessage(data: unknown) {
    const other = this.other
    if (this.closed || other === null || other.closed) return
    other.received.push(data)
    other.#waiters.splice(0).forEach((resolve) => resolve(data))
    other.onmessage?.({ data } as MessageEvent)
  }

  /** Resolves with the next message this port receives. */
  nextReceived(): Promise<unknown> {
    return new Promise((resolve) => this.#waiters.push(resolve))
  }

  close() {
    this.closed = true
  }

  start() {}
}

class FakeMessageChannel {
  readonly port1 = new FakePort()
  readonly port2 = new FakePort()
  constructor() {
    this.port1.other = this.port2
    this.port2.other = this.port1
  }
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

const REQUEST_ID = '88888888-8888-4888-8888-888888888888'

const SURFACE: PluginSurfaceDescriptor = {
  pluginSlug: 'dev-control',
  key: 'sessions',
  kind: 'page',
  route: '/dev-control/sessions',
  label: 'Sessions',
  requiredScope: 'devcontrol.sessions.read',
}
const GATEWAY = 'https://plugins.example'
const INSTALLATION_ID = '22222222-2222-4222-8222-222222222222'
const SESSION: OpenedPluginUiSession = {
  token: 'sara-ui-session.v1.test-token',
  sessionId: '66666666-6666-4666-8666-666666666666',
  nonce: 'n'.repeat(43),
  assetUrl: `${GATEWAY}/sha256/${'a'.repeat(64)}/ui/sessions.mjs`,
  frameUrl: `${GATEWAY}/v1/ui-frame`,
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
}

function renderHost(
  props: {
    state: PluginSurfaceLoadState
    grantedScopes: readonly string[]
    gatewayOrigin: string | null
    installationId?: string
    installationState?: string
  },
  locale: 'de' | 'en' = 'en'
) {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings }}
      timeZone="Europe/Berlin"
    >
      <PluginSurfaceHost {...props} />
    </NextIntlClientProvider>
  )
}

/** Renders an active installation's surface and waits for the frame, with the fake channel. */
async function renderOpenFrame() {
  renderHost({
    state: { status: 'loaded', surfaces: [SURFACE] },
    grantedScopes: [SURFACE.requiredScope],
    gatewayOrigin: GATEWAY,
    installationId: INSTALLATION_ID,
    installationState: 'active',
  })
  // `openPluginUiSession` is an already-resolved mock: one flushed act settles the session and
  // renders the frame, with no polling wait whose timeout a loaded run could exceed.
  await act(async () => {})
  const frame = screen.getByTestId('surface-frame') as HTMLIFrameElement
  const frameWindow = frame.contentWindow!
  const post = vi.spyOn(frameWindow, 'postMessage').mockImplementation(() => undefined)
  return { frameWindow, post }
}

describe('PluginSurfaceHost', () => {
  beforeEach(() => {
    vi.stubGlobal('MessageChannel', FakeMessageChannel)
    vi.mocked(openPluginUiSession).mockReset().mockResolvedValue(SESSION)
    vi.mocked(invokePluginSurface).mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('says it has not loaded rather than showing an empty list', () => {
    renderHost({ state: { status: 'loading' }, grantedScopes: [], gatewayOrigin: GATEWAY })
    expect(screen.getByText(/has not arrived yet/iu)).toBeInTheDocument()
    expect(screen.queryByText(/no plugins are installed/iu)).not.toBeInTheDocument()
  })

  it('says the listing is not wired rather than showing an empty list', () => {
    renderHost({
      state: { status: 'not-wired', missing: 'PLAT-101 installation service' },
      grantedScopes: [],
      gatewayOrigin: GATEWAY,
    })
    expect(screen.getByText(/PLAT-101 installation service/u)).toBeInTheDocument()
    expect(screen.queryByText(/no plugins are installed/iu)).not.toBeInTheDocument()
  })

  it('names the failure rather than implying a count', () => {
    renderHost({
      state: { status: 'failed', reason: 'gateway timeout' },
      grantedScopes: [],
      gatewayOrigin: GATEWAY,
    })
    expect(screen.getByText(/gateway timeout/u)).toBeInTheDocument()
    expect(screen.queryByText(/no plugins are installed/iu)).not.toBeInTheDocument()
  })

  it('reports an empty list only when the list actually loaded empty', () => {
    renderHost({
      state: { status: 'loaded', surfaces: [] },
      grantedScopes: [],
      gatewayOrigin: GATEWAY,
    })
    expect(screen.getByText(/no plugins are installed/iu)).toBeInTheDocument()
  })

  it('denies a surface visibly instead of hiding it', () => {
    renderHost({
      state: { status: 'loaded', surfaces: [SURFACE] },
      grantedScopes: [],
      gatewayOrigin: GATEWAY,
    })
    expect(screen.getByText('Sessions')).toBeInTheDocument()
    expect(screen.getByTestId('surface-denied')).toHaveTextContent('devcontrol.sessions.read')
    expect(screen.queryByTestId('surface-frame')).not.toBeInTheDocument()
  })

  it('refuses to render plugin UI when no gateway origin is configured', () => {
    renderHost({
      state: { status: 'loaded', surfaces: [SURFACE] },
      grantedScopes: [SURFACE.requiredScope],
      gatewayOrigin: null,
    })
    expect(screen.getByTestId('surface-no-gateway')).toBeInTheDocument()
    expect(screen.queryByTestId('surface-frame')).not.toBeInTheDocument()
  })

  it('opens a session and frames the gateway shell, script-sandboxed and token-free', async () => {
    renderHost({
      state: { status: 'loaded', surfaces: [SURFACE] },
      grantedScopes: [SURFACE.requiredScope],
      gatewayOrigin: GATEWAY,
      installationId: INSTALLATION_ID,
      installationState: 'active',
    })
    const frame = await screen.findByTestId('surface-frame')
    expect(openPluginUiSession).toHaveBeenCalledWith(
      { installationId: INSTALLATION_ID, surfaceKey: 'sessions', gatewayOrigin: GATEWAY },
      expect.anything()
    )
    const source = frame.getAttribute('src') ?? ''
    expect(source).toBe(`${GATEWAY}/v1/ui-frame`)
    // Absolute, so the plugin never runs on the product origin, and no session material in the URL.
    expect(new URL(source).origin).toBe(GATEWAY)
    expect(source).not.toMatch(/token|nonce|session/iu)
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  })

  it('binds the channel only to its own frame and reads nothing before the nonce handshake', async () => {
    const { frameWindow, post } = await renderOpenFrame()
    const announce = (init: MessageEventInit) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { message_type: 'SARA_PLUGIN_UI_FRAME_READY' },
            ...init,
          })
        )
      })

    // Another window (even claiming the gateway origin), another origin, or a malformed message.
    announce({ origin: GATEWAY, source: window })
    announce({ origin: 'https://evil.example', source: frameWindow })
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: frameWindow,
          data: { message_type: 'SARA_PLUGIN_UI_FRAME_READY', extra: 1 },
        })
      )
    })
    expect(post).not.toHaveBeenCalled()

    // The frame itself (opaque origin): exactly one INIT with one transferred port, no token.
    announce({ origin: 'null', source: frameWindow })
    announce({ origin: 'null', source: frameWindow })
    expect(post).toHaveBeenCalledTimes(1)
    const [message, target, transfer] = post.mock.calls[0] as unknown as [
      Record<string, unknown>,
      string,
      FakePort[],
    ]
    expect(message).toEqual({
      message_type: 'SARA_PLUGIN_UI_INIT',
      session_id: SESSION.sessionId,
      nonce: SESSION.nonce,
      asset_url: SESSION.assetUrl,
      context: {},
    })
    expect(JSON.stringify(message)).not.toMatch(/token/iu)
    expect(target).toBe('*')
    expect(transfer).toHaveLength(1)
    const port = transfer[0]!

    const failure = {
      message_type: 'ui_event',
      session_id: SESSION.sessionId,
      event: 'surface.failed',
      data: { message: 'sessions is not iterable' },
    }
    // Before the handshake, events are ignored; a wrong nonce is no handshake. The fake channel
    // delivers synchronously, so each assertion reads the state after exactly these messages.
    act(() => port.postMessage(failure))
    act(() =>
      port.postMessage({
        message_type: 'SARA_PLUGIN_UI_READY',
        session_id: SESSION.sessionId,
        nonce: 'x'.repeat(43),
      })
    )
    act(() => port.postMessage(failure))
    expect(screen.queryByTestId('surface-mount-failed')).not.toBeInTheDocument()

    act(() =>
      port.postMessage({
        message_type: 'SARA_PLUGIN_UI_READY',
        session_id: SESSION.sessionId,
        nonce: SESSION.nonce,
      })
    )
    act(() => port.postMessage(failure))
    expect(screen.getByTestId('surface-mount-failed')).toHaveTextContent('sessions is not iterable')
  })

  it('forwards only well-formed invoke requests of its own session, after the handshake', async () => {
    const answered = deferred<Awaited<ReturnType<typeof invokePluginSurface>>>()
    vi.mocked(invokePluginSurface).mockReturnValueOnce(answered.promise)
    const { frameWindow, post } = await renderOpenFrame()
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: frameWindow,
          data: { message_type: 'SARA_PLUGIN_UI_FRAME_READY' },
        })
      )
    })
    const port = (post.mock.calls[0] as unknown as [unknown, string, FakePort[]])[2][0]!
    const request = {
      message_type: 'ui_request',
      session_id: SESSION.sessionId,
      request_id: REQUEST_ID,
      method: 'invoke',
      params: { handler: 'projector.status', input: {} },
    }

    // Before the handshake nothing is forwarded.
    act(() => port.postMessage(request))
    expect(invokePluginSurface).not.toHaveBeenCalled()

    act(() =>
      port.postMessage({
        message_type: 'SARA_PLUGIN_UI_READY',
        session_id: SESSION.sessionId,
        nonce: SESSION.nonce,
      })
    )
    // Another session, another method, a malformed handler, extra fields: all ignored.
    act(() => port.postMessage({ ...request, session_id: '77777777-7777-4777-8777-777777777777' }))
    act(() => port.postMessage({ ...request, method: 'fetch' }))
    act(() => port.postMessage({ ...request, params: { handler: '../admin', input: {} } }))
    act(() => port.postMessage({ ...request, url: 'https://evil.example' }))
    expect(invokePluginSurface).not.toHaveBeenCalled()
    expect(port.received).toEqual([])

    act(() => port.postMessage(request))
    expect(invokePluginSurface).toHaveBeenCalledTimes(1)
    expect(vi.mocked(invokePluginSurface).mock.calls[0]![0]).toEqual({
      installationId: INSTALLATION_ID,
      surfaceKey: 'sessions',
      token: SESSION.token,
      handler: 'projector.status',
      input: {},
    })

    const result = { hosts_enrolled: 0, sessions: [] }
    await act(async () => {
      answered.resolve({ ok: true, result })
      await answered.promise
    })
    expect(port.received).toEqual([
      {
        message_type: 'ui_response',
        session_id: SESSION.sessionId,
        request_id: REQUEST_ID,
        ok: true,
        result,
      },
    ])
  })

  it('answers a refused invoke over the channel with the contract code and Core code', async () => {
    vi.mocked(invokePluginSurface).mockResolvedValueOnce({
      ok: false,
      code: 'PLUGIN_CAPABILITY_DENIED',
      message: 'handler_not_allowed_for_surface',
    })
    const { frameWindow, post } = await renderOpenFrame()
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: frameWindow,
          data: { message_type: 'SARA_PLUGIN_UI_FRAME_READY' },
        })
      )
    })
    const port = (post.mock.calls[0] as unknown as [unknown, string, FakePort[]])[2][0]!
    act(() =>
      port.postMessage({
        message_type: 'SARA_PLUGIN_UI_READY',
        session_id: SESSION.sessionId,
        nonce: SESSION.nonce,
      })
    )
    const replied = port.nextReceived()
    await act(async () => {
      port.postMessage({
        message_type: 'ui_request',
        session_id: SESSION.sessionId,
        request_id: REQUEST_ID,
        method: 'invoke',
        params: { handler: 'workitems.list', input: {} },
      })
      await replied
    })
    expect(await replied).toEqual({
      message_type: 'ui_response',
      session_id: SESSION.sessionId,
      request_id: REQUEST_ID,
      ok: false,
      error: { code: 'PLUGIN_CAPABILITY_DENIED', message: 'handler_not_allowed_for_surface' },
    })
  })

  it('says the installation is disabled instead of naming a permission', () => {
    renderHost(
      {
        state: { status: 'loaded', surfaces: [SURFACE] },
        grantedScopes: [],
        gatewayOrigin: GATEWAY,
        installationId: INSTALLATION_ID,
        installationState: 'disabled',
      },
      'de'
    )
    expect(screen.getByTestId('surface-inactive')).toHaveTextContent(
      'Die Installation ist deaktiviert; ihre Oberfläche wird nicht geladen.'
    )
    expect(screen.queryByTestId('surface-denied')).not.toBeInTheDocument()
    expect(openPluginUiSession).not.toHaveBeenCalled()
  })

  it('renders Core refusing an inactive installation, and a refused session, honestly', async () => {
    vi.mocked(openPluginUiSession).mockRejectedValueOnce(
      new PluginUiSessionError({ kind: 'inactive', state: 'disabled' })
    )
    const props = {
      state: { status: 'loaded', surfaces: [SURFACE] } as PluginSurfaceLoadState,
      grantedScopes: [SURFACE.requiredScope],
      gatewayOrigin: GATEWAY,
      installationId: INSTALLATION_ID,
    }
    const { unmount } = renderHost(props)
    expect(await screen.findByTestId('surface-inactive')).toHaveTextContent(/disabled/u)
    unmount()

    vi.mocked(openPluginUiSession).mockRejectedValueOnce(
      new PluginUiSessionError({ kind: 'refused', code: 'surface_scope_not_granted' })
    )
    renderHost(props)
    expect(await screen.findByTestId('surface-session-refused')).toHaveTextContent(
      'surface_scope_not_granted'
    )
    expect(screen.queryByTestId('surface-frame')).not.toBeInTheDocument()
  })

  it('does not frame anything without an installation to open a session for', async () => {
    renderHost({
      state: { status: 'loaded', surfaces: [SURFACE] },
      grantedScopes: [SURFACE.requiredScope],
      gatewayOrigin: GATEWAY,
    })
    expect(screen.getByTestId('surface-no-installation')).toBeInTheDocument()
    await waitFor(() => expect(openPluginUiSession).not.toHaveBeenCalled())
  })

  it('renders every notice in German with no leftover English copy', () => {
    renderHost({ state: { status: 'loading' }, grantedScopes: [], gatewayOrigin: GATEWAY }, 'de')
    expect(screen.getByText(/noch nicht angekommen/iu)).toBeInTheDocument()

    renderHost(
      {
        state: { status: 'loaded', surfaces: [SURFACE] },
        grantedScopes: [SURFACE.requiredScope],
        gatewayOrigin: null,
      },
      'de'
    )
    expect(screen.getByTestId('surface-no-gateway')).toHaveTextContent(/Gateway-Ursprung/u)
    expect(screen.getByTestId('surface-no-gateway')).not.toHaveTextContent(
      /no plugin gateway origin/iu
    )
  })
})
