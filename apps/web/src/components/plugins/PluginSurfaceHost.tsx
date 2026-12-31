/**
 * The host that renders a plugin's declared UI surfaces.
 *
 * A plugin declares surfaces in its manifest (`ui.surfaces`: a key, a route, an entrypoint, a
 * `label_i18n_key` and a `required_scope`). Until this component existed, those declarations had no
 * consumer: the manifest could describe a page and the product would never show it. A declaration
 * without a renderer is not a delivery, which is why DEV-407 builds both halves together.
 *
 * **Four outcomes are kept apart on purpose.** "Nothing is installed", "we have not loaded yet",
 * "the installation service does not exist yet" and "you may not see this one" are four different
 * facts, and the first is the only one that means the list is genuinely empty. Collapsing them into
 * one empty state is how a page ends up telling an operator that nothing is there when the truth is
 * that nothing was asked.
 *
 * **The iframe is deliberately origin-isolated.** `scripts/plugin-platform/boundary.mjs` refuses a
 * relative `src`, refuses the sandbox capability that would restore the embedding origin, and
 * refuses a token in the URL for exactly these paths. Plugin UI runs on the gateway origin with
 * scripting as its only granted capability, so a plugin page cannot reach product cookies, product
 * storage, or the product DOM. A URL-borne token would defeat that by landing in history, logs and
 * referrers; the session is handed over after load instead.
 *
 * **Opening a surface (PLG-L03/L05, ADR-013/016).** `PluginSurfaceFrame` asks Core for a UI session
 * for the installation and surface, hands the token to the gateway bootstrap in a header (never a
 * URL), frames the gateway's static frame shell, and binds one `MessageChannel` to it: the shell's
 * announcement is accepted only from the exact iframe `contentWindow` (its origin is opaque, so
 * the origin alone is never authority), the port is transferred once, and the shell must echo the
 * session id and one-time nonce over that port before anything else it sends is read. Every
 * message is schema-checked; anything else is ignored. The session is renewed before it expires;
 * if renewal fails, the frame is removed and the page says so.
 *
 * **Surface data (dev-control 0.7.0).** After the handshake, a well-formed `ui_request` with
 * `method: 'invoke'` for this session is forwarded to Core's surface-invoke route with the current
 * token, and the answer goes back over the same port as a `ui_response`. The host grants nothing:
 * Core checks the token's binding and that the manifest lists the handler for this surface.
 *
 * That guard is a regex over the file, comments included — so naming the forbidden sandbox flag in
 * prose trips it exactly like using it would. Blunt on purpose: a comment mentioning the flag and
 * code granting it are hard to tell apart mechanically, and the cheap direction to be wrong in is
 * the one that refuses.
 */
'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { z } from 'zod'

import { Alert, Button, Skeleton, StateNotice } from '@/design-system'
import {
  invokePluginSurface,
  openPluginUiSession,
  PluginUiSessionError,
  type OpenedPluginUiSession,
  type PluginSurfaceInvokeResult,
} from '@/lib/api/plugin-ui-session'
import styles from './plugins.module.css'

/** Namespace for this host's own notices (loading/failed/not-wired/empty/denied/no-gateway). Surface
 *  labels are resolved by the caller before they ever reach this component -- see
 *  `PluginInstallationDetail`'s `resolveSurfaceLabel`. */
export const PLUGIN_SURFACE_HOST_NAMESPACE = 'settings.plugins.host' as const

export interface PluginSurfaceDescriptor {
  readonly pluginSlug: string
  readonly key: string
  readonly kind: 'nav' | 'page' | 'settings' | 'dashboard' | 'badge' | 'command'
  readonly route: string
  readonly label: string
  readonly requiredScope: string
}

export type PluginSurfaceLoadState =
  /** The installation service that would list installed plugins does not exist yet (PLAT-101). */
  | { readonly status: 'not-wired'; readonly missing: string }
  | { readonly status: 'loading' }
  | { readonly status: 'loaded'; readonly surfaces: readonly PluginSurfaceDescriptor[] }
  | { readonly status: 'failed'; readonly reason: string }

export interface PluginSurfaceHostProps {
  readonly state: PluginSurfaceLoadState
  readonly grantedScopes: readonly string[]
  /**
   * Absolute origin serving plugin UI, e.g. `https://plugins.example`. Absent means the gateway is
   * not configured, which is a different fact from "no plugins" and is rendered as such.
   */
  readonly gatewayOrigin: string | null
  /**
   * The installation the surfaces belong to. A UI session is issued per installation, so without it
   * no surface can be opened, and the host says so instead of framing an address that cannot load.
   */
  readonly installationId?: string
  /**
   * The installation's lifecycle state when the caller knows it. Anything other than `active` is
   * rendered as "not active" before any permission question: a disabled installation is not a
   * missing grant.
   */
  readonly installationState?: string
}

/** At most this many surface requests are forwarded at once; more are answered rate-limited. */
const MAX_IN_FLIGHT_REQUESTS = 4

/** Renew this long before the session expires (sessions live at most five minutes). */
const RENEW_MARGIN_MS = 60_000
const MIN_RENEW_DELAY_MS = 5_000

/**
 * The frame protocol, mirrored from `@sara/plugin-contracts` `ui-session.ts` (`UiHandshakeSchema`,
 * the `ui_event` member of `UiSessionMessageSchema`) and the gateway's frame shell
 * (`apps/plugin-gateway/src/frame-shell.ts`). The contracts package imports `node:crypto`, so the
 * browser bundle carries these three shapes instead of the package.
 */
const FrameAnnouncementSchema = z
  .object({ message_type: z.literal('SARA_PLUGIN_UI_FRAME_READY') })
  .strict()
const FrameHandshakeSchema = z
  .object({
    message_type: z.literal('SARA_PLUGIN_UI_READY'),
    session_id: z.string().uuid(),
    nonce: z.string().min(32).max(300),
  })
  .strict()
const FrameEventSchema = z
  .object({
    message_type: z.literal('ui_event'),
    session_id: z.string().uuid(),
    event: z.string().min(1).max(200),
    data: z.unknown(),
  })
  .strict()
const MountFailureSchema = z.object({ message: z.string().max(300) })
/**
 * The one `ui_request` the host forwards (the contract's `ui_request` member, `method: 'invoke'`):
 * a handler key and a JSON object input. Core decides whether the surface may call that handler.
 */
const FrameInvokeRequestSchema = z
  .object({
    message_type: z.literal('ui_request'),
    session_id: z.string().uuid(),
    request_id: z.string().uuid(),
    method: z.literal('invoke'),
    params: z
      .object({
        handler: z
          .string()
          .max(160)
          .regex(/^[a-z][a-z0-9]*(?:\.[a-z0-9_-]+)+$/u),
        input: z.record(z.string(), z.unknown()),
      })
      .strict(),
  })
  .strict()

/**
 * Whether a window message comes from this host's own plugin frame. The frame is sandboxed without
 * the same-origin capability, so its origin is opaque (`"null"`); the exact `contentWindow` is what
 * identifies it, and the origin check only excludes everything that is neither opaque nor the
 * gateway.
 */
export function isFromPluginFrame(
  event: Pick<MessageEvent, 'origin' | 'source'>,
  frame: HTMLIFrameElement | null,
  gatewayOrigin: string
): boolean {
  if (frame === null || frame.contentWindow === null) return false
  if (event.source !== frame.contentWindow) return false
  return event.origin === 'null' || event.origin === gatewayOrigin
}

const Notice = ({ title, detail }: { title: string; detail: string }) => (
  <Alert title={title} description={detail} />
)

type SessionPhase =
  | { readonly status: 'opening' }
  | { readonly status: 'open' }
  | { readonly status: 'inactive'; readonly state: string | null }
  | { readonly status: 'refused'; readonly code: string }
  | { readonly status: 'unavailable'; readonly code: string }
  | { readonly status: 'expired' }

type MountPhase =
  | { readonly status: 'waiting' }
  | { readonly status: 'mounted' }
  | { readonly status: 'failed'; readonly message: string }

function PluginSurfaceFrame({
  installationId,
  surface,
  gatewayOrigin,
}: {
  installationId: string
  surface: PluginSurfaceDescriptor
  gatewayOrigin: string
}) {
  const t = useTranslations(PLUGIN_SURFACE_HOST_NAMESPACE)
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [phase, setPhase] = useState<SessionPhase>({ status: 'opening' })
  /** The session the channel is bound to: the first one of an attempt. Renewals re-authorize it. */
  const [session, setSession] = useState<OpenedPluginUiSession | null>(null)
  /** The newest token (renewals replace it); forwarded requests always use the current one. */
  const tokenRef = useRef<string | null>(null)
  const [mount, setMount] = useState<MountPhase>({ status: 'waiting' })

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    setPhase({ status: 'opening' })
    setSession(null)
    setMount({ status: 'waiting' })
    tokenRef.current = null

    const open = async (renewal: boolean): Promise<void> => {
      try {
        const opened = await openPluginUiSession(
          { installationId, surfaceKey: surface.key, gatewayOrigin },
          controller.signal
        )
        if (controller.signal.aborted) return
        tokenRef.current = opened.token
        if (!renewal) setSession(opened)
        setPhase({ status: 'open' })
        const delay = Math.max(
          Date.parse(opened.expiresAt) - Date.now() - RENEW_MARGIN_MS,
          MIN_RENEW_DELAY_MS
        )
        timer = setTimeout(() => void open(true), delay)
      } catch (error) {
        if (controller.signal.aborted) return
        const failure =
          error instanceof PluginUiSessionError
            ? error.failure
            : ({ kind: 'unavailable', code: 'unexpected' } as const)
        if (failure.kind === 'inactive') setPhase({ status: 'inactive', state: failure.state })
        else if (renewal && failure.kind === 'unavailable') setPhase({ status: 'expired' })
        else setPhase({ status: failure.kind, code: failure.code })
      }
    }
    void open(false)
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [installationId, surface.key, gatewayOrigin, attempt])

  const channelOpen = phase.status === 'open' && session !== null
  useEffect(() => {
    if (!channelOpen || session === null) return
    let channel: MessageChannel | null = null
    let handshaken = false
    let inFlight = 0
    const requests = new AbortController()

    const respond = (requestId: string, answer: PluginSurfaceInvokeResult) => {
      if (requests.signal.aborted || channel === null) return
      channel.port1.postMessage(
        answer.ok
          ? {
              message_type: 'ui_response',
              session_id: session.sessionId,
              request_id: requestId,
              ok: true,
              result: answer.result,
            }
          : {
              message_type: 'ui_response',
              session_id: session.sessionId,
              request_id: requestId,
              ok: false,
              error: { code: answer.code, message: answer.message },
            }
      )
    }

    const forward = async (request: z.infer<typeof FrameInvokeRequestSchema>) => {
      const token = tokenRef.current
      if (token === null) {
        respond(request.request_id, {
          ok: false,
          code: 'PLUGIN_UI_SESSION_EXPIRED',
          message: 'ui_session_required',
        })
        return
      }
      if (inFlight >= MAX_IN_FLIGHT_REQUESTS) {
        respond(request.request_id, {
          ok: false,
          code: 'PLUGIN_RATE_LIMITED',
          message: 'too_many_requests',
        })
        return
      }
      inFlight += 1
      try {
        const answer = await invokePluginSurface(
          {
            installationId,
            surfaceKey: surface.key,
            token,
            handler: request.params.handler,
            input: request.params.input,
          },
          requests.signal
        )
        respond(request.request_id, answer)
      } catch {
        respond(request.request_id, {
          ok: false,
          code: 'PLUGIN_RUNNER_CRASH',
          message: 'core_unreachable',
        })
      } finally {
        inFlight -= 1
      }
    }

    const onPortMessage = (event: MessageEvent) => {
      if (!handshaken) {
        const handshake = FrameHandshakeSchema.safeParse(event.data)
        if (
          handshake.success &&
          handshake.data.session_id === session.sessionId &&
          handshake.data.nonce === session.nonce
        ) {
          handshaken = true
        }
        return
      }
      const request = FrameInvokeRequestSchema.safeParse(event.data)
      if (request.success) {
        if (request.data.session_id === session.sessionId) void forward(request.data)
        return
      }
      const message = FrameEventSchema.safeParse(event.data)
      if (!message.success || message.data.session_id !== session.sessionId) return
      if (message.data.event === 'surface.mounted') setMount({ status: 'mounted' })
      if (message.data.event === 'surface.failed') {
        const failure = MountFailureSchema.safeParse(message.data.data)
        setMount({ status: 'failed', message: failure.success ? failure.data.message : '' })
      }
    }

    const onWindowMessage = (event: MessageEvent) => {
      const frame = frameRef.current
      if (channel !== null || !isFromPluginFrame(event, frame, gatewayOrigin)) return
      if (!FrameAnnouncementSchema.safeParse(event.data).success) return
      channel = new MessageChannel()
      channel.port1.onmessage = onPortMessage
      // The frame's origin is opaque, so no narrower target origin exists; the message carries no
      // token (only the session id, the one-time nonce and the tokenless asset URL) and is sent
      // exactly once, to the exact window that announced itself.
      frame!.contentWindow!.postMessage(
        {
          message_type: 'SARA_PLUGIN_UI_INIT',
          session_id: session.sessionId,
          nonce: session.nonce,
          asset_url: session.assetUrl,
          context: {},
        },
        '*',
        [channel.port2]
      )
    }

    window.addEventListener('message', onWindowMessage)
    return () => {
      requests.abort()
      window.removeEventListener('message', onWindowMessage)
      channel?.port1.close()
    }
  }, [channelOpen, session, gatewayOrigin, installationId, surface.key])

  if (phase.status === 'inactive') {
    return (
      <p className={styles.muted} data-testid="surface-inactive">
        {phase.state === 'disabled' || phase.state === null
          ? t('disabled')
          : t('inactive', { state: phase.state })}
      </p>
    )
  }
  if (phase.status === 'refused' || phase.status === 'unavailable' || phase.status === 'expired') {
    return (
      <div
        className={`${styles.between} ${styles.muted}`}
        data-testid={`surface-session-${phase.status}`}
      >
        <span>
          {phase.status === 'expired'
            ? t('session.expired')
            : t(phase.status === 'refused' ? 'session.refused' : 'session.unavailable', {
                code: phase.code,
              })}
        </span>
        <Button variant="neutral" size="sm" onClick={() => setAttempt((value) => value + 1)}>
          {t('session.retry')}
        </Button>
      </div>
    )
  }
  if (phase.status === 'opening' || session === null) {
    return (
      <div className={styles.group} data-testid="surface-session-opening">
        <StateNotice kind="loading" message={t('session.opening')} />
        <Skeleton size="lg" />
      </div>
    )
  }
  return (
    <>
      <iframe
        ref={frameRef}
        title={surface.label}
        data-testid="surface-frame"
        className={styles.frame}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={session.frameUrl}
      />
      {mount.status === 'waiting' ? (
        <p className={styles.meta} data-testid="surface-mount-waiting">
          {t('session.starting')}
        </p>
      ) : null}
      {mount.status === 'failed' ? (
        <p className={styles.muted} data-testid="surface-mount-failed">
          {t('session.mountFailed', { message: mount.message || '-' })}
        </p>
      ) : null}
    </>
  )
}

export function PluginSurfaceHost({
  state,
  grantedScopes,
  gatewayOrigin,
  installationId,
  installationState,
}: PluginSurfaceHostProps) {
  const t = useTranslations(PLUGIN_SURFACE_HOST_NAMESPACE)

  if (state.status === 'loading') {
    return <Notice title={t('loading.title')} detail={t('loading.detail')} />
  }
  if (state.status === 'failed') {
    return (
      <Notice title={t('failed.title')} detail={t('failed.detail', { reason: state.reason })} />
    )
  }
  if (state.status === 'not-wired') {
    return (
      <Notice
        title={t('notWired.title')}
        detail={t('notWired.detail', { missing: state.missing })}
      />
    )
  }
  if (state.surfaces.length === 0) {
    return <Notice title={t('empty.title')} detail={t('empty.detail')} />
  }

  const inactive = installationState !== undefined && installationState !== 'active'

  return (
    <ul className={styles.list}>
      {state.surfaces.map((surface) => {
        const granted = grantedScopes.includes(surface.requiredScope)
        return (
          <li key={`${surface.pluginSlug}:${surface.key}`} className={styles.group}>
            <div className={styles.between}>
              <h2 className={styles.strong}>{surface.label}</h2>
              <span className={styles.meta}>
                {surface.pluginSlug} · {surface.kind}
              </span>
            </div>
            {inactive ? (
              <p className={styles.muted} data-testid="surface-inactive">
                {installationState === 'disabled'
                  ? t('disabled')
                  : t('inactive', { state: installationState })}
              </p>
            ) : !granted ? (
              <p className={styles.muted} data-testid="surface-denied">
                {t('denied', { scope: surface.requiredScope })}
              </p>
            ) : gatewayOrigin === null ? (
              <p className={styles.muted} data-testid="surface-no-gateway">
                {t('noGateway')}
              </p>
            ) : installationId === undefined ? (
              <p className={styles.muted} data-testid="surface-no-installation">
                {t('noInstallation')}
              </p>
            ) : (
              <PluginSurfaceFrame
                installationId={installationId}
                surface={surface}
                gatewayOrigin={gatewayOrigin}
              />
            )}
          </li>
        )
      })}
    </ul>
  )
}
