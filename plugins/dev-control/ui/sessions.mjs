/**
 * The dev-control sessions surface, served on the plugin gateway origin.
 *
 * It runs inside an iframe whose only granted capability is scripting, so it has no access to the
 * product's cookies, storage or DOM, and no network connection of its own. It receives its session
 * after load rather than through its URL: a token in a URL lands in history, server logs and
 * referrers, which is exactly the leak the isolation exists to prevent.
 *
 * Data (0.7.0): the gateway's frame shell hands `mount` an `invoke(handler, input)` function that
 * travels over the host's verified message channel to Core's surface-invoke route. This surface
 * may call only what the manifest lists in its `handlers` (`projector.status`); Core refuses
 * everything else. It renders what the handler reports and nothing it does not:
 *
 * - `hosts_enrolled === 0`: no host is connected through the host bridge, so the plugin cannot know
 *   about any session. That is said as such — never as "there are no sessions".
 * - hosts, no sessions: the connected hosts report none.
 * - otherwise the list.
 * - a refused or failed request, or an answer of the wrong shape, is shown as that, with its code.
 */
export const TEXT = Object.freeze({
  loading: 'Sitzungen werden geladen …',
  noHosts:
    'Keine Hosts verbunden — Sitzungen erscheinen, sobald ein Host über die Host-Bridge angemeldet ist.',
  noSessions: 'Die verbundenen Hosts melden keine Sitzungen.',
  noChannel:
    'Diese Oberfläche wurde ohne Datenkanal geladen; Sitzungen können nicht abgefragt werden.',
  failed: 'Sitzungen konnten nicht geladen werden',
  invalid: 'Die Antwort des Plugins hat eine unerwartete Form.',
})

const STATUS_HANDLER = 'projector.status'

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

const paragraph = (doc, text, state) => {
  const element = doc.createElement('p')
  element.dataset.state = state
  element.textContent = text
  return element
}

/** Renders one `projector.status` result into `root`. Exported for the surface's own test. */
export const renderStatus = (root, result) => {
  const doc = root.ownerDocument
  if (
    !isRecord(result) ||
    !Number.isSafeInteger(result.hosts_enrolled) ||
    result.hosts_enrolled < 0 ||
    !Array.isArray(result.sessions)
  ) {
    root.replaceChildren(paragraph(doc, TEXT.invalid, 'invalid'))
    return
  }
  if (result.hosts_enrolled === 0) {
    root.replaceChildren(paragraph(doc, TEXT.noHosts, 'no-hosts'))
    return
  }
  if (result.sessions.length === 0) {
    root.replaceChildren(paragraph(doc, TEXT.noSessions, 'no-sessions'))
    return
  }
  const list = doc.createElement('ul')
  for (const session of result.sessions) {
    if (!isRecord(session) || typeof session.sessionId !== 'string') continue
    const lifecycle = typeof session.lifecycle === 'string' ? session.lifecycle : 'unknown'
    const item = doc.createElement('li')
    item.dataset.lifecycle = lifecycle
    item.textContent = `${session.sessionId} — ${lifecycle}`
    list.append(item)
  }
  root.replaceChildren(list)
}

export const surface = {
  key: 'sessions',
  mount(root, context) {
    const doc = root.ownerDocument
    let disposed = false
    const invoke = isRecord(context) ? context.invoke : undefined
    if (typeof invoke !== 'function') {
      root.replaceChildren(paragraph(doc, TEXT.noChannel, 'no-channel'))
      return () => root.replaceChildren()
    }
    root.replaceChildren(paragraph(doc, TEXT.loading, 'loading'))
    Promise.resolve()
      .then(() => invoke(STATUS_HANDLER, {}))
      .then(
        (result) => {
          if (!disposed) renderStatus(root, result)
        },
        (error) => {
          if (disposed) return
          const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'unknown'
          const detail =
            isRecord(error) && typeof error.message === 'string' && error.message !== code
              ? `: ${error.message.slice(0, 200)}`
              : ''
          root.replaceChildren(paragraph(doc, `${TEXT.failed} (${code}${detail}).`, 'failed'))
        }
      )
    return () => {
      disposed = true
      root.replaceChildren()
    }
  },
}
