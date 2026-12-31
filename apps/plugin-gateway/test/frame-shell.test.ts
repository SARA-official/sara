import { webcrypto } from 'node:crypto'
import vm from 'node:vm'

import { describe, expect, it } from 'vitest'

import { FRAME_SHELL_SCRIPT } from '../src/frame-shell'

/**
 * The frame shell's browser script, run in a bare context with a fake window, parent and port.
 *
 * The one substitution: the shell's `import(assetUrl.href)` becomes a stub that returns a test
 * surface, because a vm script can only import dynamically behind an experimental Node flag. The
 * test asserts that exact call occurs once, so the substitution cannot silently miss.
 */
const GATEWAY = 'https://plugins.example.test'
const SESSION_ID = '66666666-6666-4666-8666-666666666666'
const ASSET_URL = `${GATEWAY}/sha256/${'a'.repeat(64)}/ui/sessions.mjs`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

interface FakePort {
  readonly sent: Record<string, unknown>[]
  onmessage: ((event: { data: unknown }) => void) | null
  postMessage(data: Record<string, unknown>): void
}

type Invoke = (handler: unknown, input?: unknown) => Promise<unknown>

async function startShell(): Promise<{ port: FakePort; invoke: Invoke; imported: string[] }> {
  const IMPORT_CALL = 'import(assetUrl.href)'
  expect(FRAME_SHELL_SCRIPT.split(IMPORT_CALL)).toHaveLength(2)
  const script = FRAME_SHELL_SCRIPT.replace(IMPORT_CALL, '__importSurface(assetUrl.href)')

  let listener: ((event: unknown) => void) | null = null
  const parent = { postMessage: () => undefined }
  const window = {
    location: { href: `${GATEWAY}/v1/ui-frame` },
    parent,
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      if (type === 'message') listener = handler
    },
  }
  let mounted!: (context: { invoke: Invoke }) => void
  const mount = new Promise<{ invoke: Invoke }>((resolve) => (mounted = resolve))
  const imported: string[] = []
  vm.runInNewContext(script, {
    window,
    document: { getElementById: () => ({}) },
    crypto: webcrypto,
    URL,
    setTimeout,
    clearTimeout,
    __importSurface: async (href: string) => {
      imported.push(href)
      return {
        surface: { key: 'sessions', mount: (_root: unknown, context: never) => mounted(context) },
      }
    },
  })

  const port: FakePort = {
    sent: [],
    onmessage: null,
    postMessage(data) {
      this.sent.push(data)
    },
  }
  listener!({
    source: parent,
    data: {
      message_type: 'SARA_PLUGIN_UI_INIT',
      session_id: SESSION_ID,
      nonce: 'n'.repeat(43),
      asset_url: ASSET_URL,
      context: {},
    },
    ports: [port],
  })
  const { invoke } = await mount
  return { port, invoke, imported }
}

describe('frame shell invoke bridge', () => {
  it('hands the surface an invoke that posts a contract ui_request and resolves its response', async () => {
    const { port, invoke, imported } = await startShell()
    expect(imported).toEqual([ASSET_URL])
    expect(port.sent[0]).toEqual({
      message_type: 'SARA_PLUGIN_UI_READY',
      session_id: SESSION_ID,
      nonce: 'n'.repeat(43),
    })

    const pending = invoke('projector.status', {})
    const request = port.sent[port.sent.length - 1]!
    expect(request).toMatchObject({
      message_type: 'ui_request',
      session_id: SESSION_ID,
      method: 'invoke',
      params: { handler: 'projector.status', input: {} },
    })
    expect(String(request.request_id)).toMatch(UUID)

    // A response for another session or another request is not this answer.
    port.onmessage!({
      data: {
        message_type: 'ui_response',
        session_id: '77777777-7777-4777-8777-777777777777',
        request_id: request.request_id,
        ok: true,
        result: 'wrong',
      },
    })
    port.onmessage!({
      data: {
        message_type: 'ui_response',
        session_id: SESSION_ID,
        request_id: '88888888-8888-4888-8888-888888888888',
        ok: true,
        result: 'wrong',
      },
    })
    port.onmessage!({
      data: {
        message_type: 'ui_response',
        session_id: SESSION_ID,
        request_id: request.request_id,
        ok: true,
        result: { hosts_enrolled: 0 },
      },
    })
    await expect(pending).resolves.toEqual({ hosts_enrolled: 0 })
  })

  it('rejects with the response code, and refuses an invalid handler without posting', async () => {
    const { port, invoke } = await startShell()
    const pending = invoke('workitems.list', {})
    const request = port.sent[port.sent.length - 1]!
    port.onmessage!({
      data: {
        message_type: 'ui_response',
        session_id: SESSION_ID,
        request_id: request.request_id,
        ok: false,
        error: { code: 'PLUGIN_CAPABILITY_DENIED', message: 'handler_not_allowed_for_surface' },
      },
    })
    await expect(pending).rejects.toMatchObject({
      code: 'PLUGIN_CAPABILITY_DENIED',
      message: 'handler_not_allowed_for_surface',
    })

    const before = port.sent.length
    await expect(invoke(42)).rejects.toMatchObject({ code: 'PLUGIN_VALIDATION_FAILED' })
    expect(port.sent).toHaveLength(before)
  })
})
