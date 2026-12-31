/**
 * The frame shell: the one document the product host frames on the gateway origin.
 *
 * A plugin surface entrypoint is a JavaScript module exporting `surface = { key, mount(root, ctx) }`
 * (`plugins/dev-control/ui/sessions.mjs`), not a document, so it cannot be framed directly. The
 * shell is plugin-agnostic, static and identical for every plugin; it holds no session, no token
 * and no plugin code. It is served with the asset CSP (`headers.ts`): scripts only from the gateway
 * origin, no network connection of its own, `sandbox allow-scripts`, framed only by the product
 * origins. Inside the host's sandboxed iframe its origin is opaque.
 *
 * Sequence (ADR-013: the parent binds the channel to the exact `contentWindow`, UI session, nonce
 * and transferred port):
 * 1. the shell announces itself to `window.parent` (`SARA_PLUGIN_UI_FRAME_READY`, no data);
 * 2. the parent, having checked `event.source === iframe.contentWindow`, posts
 *    `SARA_PLUGIN_UI_INIT` with the session id, the one-time nonce, the tokenless asset URL and one
 *    transferred `MessagePort`; the shell accepts exactly one INIT, only from `window.parent`, only
 *    for a content-addressed URL on its own origin;
 * 3. the shell answers `SARA_PLUGIN_UI_READY` (session id + nonce) over that port, imports the
 *    module (a CORS request with `Origin: null`, which the asset route grants) and mounts it;
 *    `surface.mounted` / `surface.failed` go back over the port as `ui_event`s.
 * 4. `mount` receives `context.invoke(handler, input)`: it posts a contract `ui_request`
 *    (`method: 'invoke'`, `params: { handler, input }`) over the same port and resolves with the
 *    matching `ui_response` (by session id and request id), or rejects with an `Error` carrying the
 *    response's `code`. The shell holds no authority: the host decides whether to forward the
 *    request, and Core decides whether the surface may call that handler at all.
 */
export const FRAME_SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>SARA plugin surface</title>
<script type="module" src="/v1/ui-frame.mjs"></script>
</head>
<body><div id="root"></div></body>
</html>
`

export const FRAME_SHELL_SCRIPT = `const root = document.getElementById('root')
const ownOrigin = new URL(window.location.href).origin
let started = false

const REQUEST_TIMEOUT_MS = 60000

const report = (port, sessionId, event, data) =>
  port.postMessage({ message_type: 'ui_event', session_id: sessionId, event, data })

const requestId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20)
}

const failure = (code, message) => {
  const error = new Error(message || code)
  error.code = code
  return error
}

const createInvoke = (port, sessionId) => {
  const pending = new Map()
  port.onmessage = (event) => {
    const data = event.data
    if (data === null || typeof data !== 'object' || data.message_type !== 'ui_response') return
    if (data.session_id !== sessionId || typeof data.request_id !== 'string') return
    const entry = pending.get(data.request_id)
    if (!entry) return
    pending.delete(data.request_id)
    clearTimeout(entry.timer)
    if (data.ok === true) entry.resolve(data.result)
    else {
      const error = data.error !== null && typeof data.error === 'object' ? data.error : {}
      entry.reject(failure(String(error.code || 'PLUGIN_VALIDATION_FAILED'), String(error.message || '')))
    }
  }
  return (handler, input) =>
    new Promise((resolve, reject) => {
      if (typeof handler !== 'string' || handler.length === 0 || handler.length > 160) {
        reject(failure('PLUGIN_VALIDATION_FAILED', 'invalid handler'))
        return
      }
      const id = requestId()
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(failure('PLUGIN_DISPATCH_TIMEOUT', 'no response'))
      }, REQUEST_TIMEOUT_MS)
      pending.set(id, { resolve, reject, timer })
      port.postMessage({
        message_type: 'ui_request',
        session_id: sessionId,
        request_id: id,
        method: 'invoke',
        params: { handler, input: input === undefined ? {} : input },
      })
    })
}

window.addEventListener('message', (event) => {
  if (started || event.source !== window.parent) return
  const data = event.data
  const port = event.ports && event.ports[0]
  if (!port || data === null || typeof data !== 'object') return
  if (data.message_type !== 'SARA_PLUGIN_UI_INIT') return
  if (typeof data.session_id !== 'string' || typeof data.nonce !== 'string') return
  if (typeof data.asset_url !== 'string') return
  let assetUrl
  try {
    assetUrl = new URL(data.asset_url)
  } catch {
    return
  }
  if (
    assetUrl.origin !== ownOrigin ||
    assetUrl.search !== '' ||
    assetUrl.hash !== '' ||
    !/^\\/sha256\\/[a-f0-9]{64}\\/[A-Za-z0-9_./-]+$/.test(assetUrl.pathname)
  ) {
    return
  }
  started = true
  const sessionId = data.session_id
  port.postMessage({ message_type: 'SARA_PLUGIN_UI_READY', session_id: sessionId, nonce: data.nonce })
  const context = {
    ...(data.context !== null && typeof data.context === 'object' ? data.context : {}),
    invoke: createInvoke(port, sessionId),
  }
  import(assetUrl.href)
    .then((module) => {
      const surface = module.surface
      if (!surface || typeof surface.mount !== 'function') {
        throw new Error('The module exports no surface with a mount function.')
      }
      surface.mount(root, context)
      report(port, sessionId, 'surface.mounted', null)
    })
    .catch((error) => {
      const message = error && error.message ? String(error.message) : String(error)
      report(port, sessionId, 'surface.failed', { message: message.slice(0, 300) })
    })
})

window.parent.postMessage({ message_type: 'SARA_PLUGIN_UI_FRAME_READY' }, '*')
`
