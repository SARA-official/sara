/**
 * The dev-control sessions surface (`plugins/dev-control/ui/sessions.mjs`, 0.7.0), rendered into a
 * real DOM with the `invoke` function the gateway's frame shell hands it.
 *
 * It lives here because this is where a DOM test environment runs and a repository gate selects it:
 * no gate runs tests under `plugins/`. The module is the file the gateway serves, imported as is.
 */
import { describe, expect, it, vi } from 'vitest'

import { surface, TEXT } from '../../../../../plugins/dev-control/ui/sessions.mjs'

/** Every microtask queued so far (the surface's promise chain) has run once this resolves. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

const mount = async (invoke: unknown) => {
  const root = document.createElement('div')
  const dispose = surface.mount(root, { invoke })
  await settled()
  return { root, dispose }
}

describe('dev-control sessions surface', () => {
  it('asks projector.status once, with an empty input', async () => {
    const invoke = vi.fn(async () => ({ hosts_enrolled: 0, sessions: [] }))
    await mount(invoke)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('projector.status', {})
  })

  it('says no host is connected, not that no sessions exist, when none is enrolled', async () => {
    const { root } = await mount(async () => ({ hosts_enrolled: 0, sessions: [] }))
    expect(root.textContent).toBe(
      'Keine Hosts verbunden — Sitzungen erscheinen, sobald ein Host über die Host-Bridge angemeldet ist.'
    )
    expect(root.querySelector('ul')).toBeNull()
  })

  it('renders the sessions the connected hosts report', async () => {
    const { root } = await mount(async () => ({
      hosts_enrolled: 1,
      sessions: [
        { sessionId: 'claude-1', lifecycle: 'running' },
        { sessionId: 'codex-2', lifecycle: 'idle' },
      ],
    }))
    const items = [...root.querySelectorAll('li')]
    expect(items.map((item) => item.textContent)).toEqual(['claude-1 — running', 'codex-2 — idle'])
    expect(items.map((item) => item.dataset.lifecycle)).toEqual(['running', 'idle'])
  })

  it('distinguishes connected hosts with no sessions from no hosts', async () => {
    const { root } = await mount(async () => ({ hosts_enrolled: 2, sessions: [] }))
    expect(root.textContent).toBe(TEXT.noSessions)
  })

  it('shows a refused request with its code instead of an empty list', async () => {
    const { root } = await mount(async () => {
      throw Object.assign(new Error('handler_not_allowed_for_surface'), {
        code: 'PLUGIN_CAPABILITY_DENIED',
      })
    })
    expect(root.textContent).toContain(TEXT.failed)
    expect(root.textContent).toContain('PLUGIN_CAPABILITY_DENIED: handler_not_allowed_for_surface')
    expect(root.textContent).not.toContain(TEXT.noHosts)
  })

  it('refuses an answer of the wrong shape, and says so without a data channel', async () => {
    expect((await mount(async () => ({ sessions: 'nope' }))).root.textContent).toBe(TEXT.invalid)
    expect((await mount(undefined)).root.textContent).toBe(TEXT.noChannel)
  })

  it('renders nothing after it was disposed', async () => {
    let answer!: (value: unknown) => void
    const root = document.createElement('div')
    const dispose = surface.mount(root, {
      invoke: () => new Promise((resolve) => (answer = resolve)),
    })
    expect(root.textContent).toBe(TEXT.loading)
    await Promise.resolve()
    dispose()
    answer({ hosts_enrolled: 0, sessions: [] })
    await settled()
    expect(root.textContent).toBe('')
  })
})
