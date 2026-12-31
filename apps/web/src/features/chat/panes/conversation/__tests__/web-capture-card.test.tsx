/**
 * The `web_browse` capture card: Core's `web_captures` projection, mapped by the real read model
 * and rendered by the real turn. Only the asset download is faked — no network, no live call.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { toChatMessageView } from '../../../data/chat-read-model'
import { MessageTurn } from '../MessageTurn'
import { testMessages } from './test-harness'

const mocks = vi.hoisted(() => ({ fetchAssetFile: vi.fn() }))

vi.mock('@/lib/api/assets', () => ({ assetsAPI: { fetchAssetFile: mocks.fetchAssetFile } }))

const ASSET_ID = '5b1f6f0e-6a55-4d0e-9d0a-1f6f5f3a2b10'
const PDF_ASSET_ID = '5b1f6f0e-6a55-4d0e-9d0a-1f6f5f3a2b11'
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])

const messages = {
  ...testMessages,
  chat: {
    ...testMessages.chat,
    /* Verbatim from `messages/en/chat.json` — a paraphrase here would test the paraphrase. */
    capture: {
      capturedAt: 'Captured {date}, {time}',
      close: 'Close',
      enlarge: 'Show full size: {title}',
      kindPdf: 'PDF',
      kindScreenshot: 'Screenshot',
      loading: 'Loading preview',
      openInFiles: 'Open in Files',
      openSource: 'Open source page: {domain}',
      unavailable: 'Preview unavailable',
      untitled: 'Web page',
    },
  },
}

const actions = {
  onCopyMessage: null,
  onCopyTranscript: null,
  onFork: null,
  onToggleContext: null,
  onDelete: null,
}

function transportRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'message-1',
    thread_id: 'thread-1',
    role: 'assistant',
    content: 'The screenshot is shown below.',
    created_at: '2026-10-05T10:00:05.000Z',
    sources: [],
    web_captures: [
      {
        kind: 'screenshot',
        asset_id: ASSET_ID,
        asset_version_id: null,
        mime: 'image/png',
        size_bytes: 2048,
        title: 'Example article',
        requested_url: 'https://example.org/start',
        final_url: 'https://example.org/article',
        fetched_at: '2026-10-05T10:00:00.000Z',
      },
    ],
    ...overrides,
  }
}

function renderTurn(row: Record<string, unknown>) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="Europe/Vienna">
      <MessageTurn
        message={toChatMessageView(row)}
        isSourceTurnActive={false}
        onSelectMessageSources={vi.fn()}
        onOpenSourcePeek={vi.fn()}
        actions={actions}
      >
        Body
      </MessageTurn>
    </NextIntlClientProvider>
  )
}

describe('web_browse capture card', () => {
  beforeEach(() => {
    mocks.fetchAssetFile.mockReset()
    URL.createObjectURL = vi.fn(() => 'blob:capture-preview')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows the screenshot with title, source, capture time and the Files link', async () => {
    mocks.fetchAssetFile.mockResolvedValue({
      blob: new Blob([PNG_BYTES], { type: 'image/png' }),
      filename: 'web-example.org.png',
      mime: 'image/png',
    })
    const { container } = renderTurn(transportRow())

    const card = container.querySelector(`[data-sara-chat-web-capture="${ASSET_ID}"]`)
    expect(card).not.toBeNull()
    expect(screen.getByText('Example article')).toBeInTheDocument()
    expect(screen.getByText('Screenshot')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open source page: example.org' })).toHaveAttribute(
      'href',
      'https://example.org/article'
    )
    expect(screen.getByRole('link', { name: 'Open in Files' })).toHaveAttribute(
      'href',
      `/dam?asset=${ASSET_ID}`
    )
    expect(card?.querySelector('time')).toHaveAttribute('datetime', '2026-10-05T10:00:00.000Z')
    expect(card?.querySelector('time')?.textContent).toContain('12:00')

    const enlarge = await screen.findByRole('button', {
      name: 'Show full size: Example article',
    })
    expect(mocks.fetchAssetFile).toHaveBeenCalledWith(ASSET_ID)
    expect(enlarge.querySelector('img')).toHaveAttribute('src', 'blob:capture-preview')

    fireEvent.click(enlarge)
    const dialog = await screen.findByRole('dialog', { name: 'Example article' })
    expect(dialog.querySelector('img')).toHaveAttribute('alt', 'Example article')
  })

  it('states that the preview is unavailable when the reader cannot read the asset', async () => {
    mocks.fetchAssetFile.mockRejectedValue(new Error('forbidden'))
    renderTurn(transportRow())

    expect(await screen.findByText('Preview unavailable')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Show full size/ })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open in Files' })).toBeInTheDocument()
  })

  it('refuses bytes that are not the declared image type', async () => {
    mocks.fetchAssetFile.mockResolvedValue({
      blob: new Blob(['<svg onload="alert(1)"/>'], { type: 'image/png' }),
      filename: 'web-example.org.png',
      mime: 'image/png',
    })
    renderTurn(transportRow())

    expect(await screen.findByText('Preview unavailable')).toBeInTheDocument()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('links a PDF capture to Files without downloading it', () => {
    const { container } = renderTurn(
      transportRow({
        web_captures: [
          {
            kind: 'pdf',
            asset_id: PDF_ASSET_ID,
            title: null,
            final_url: 'https://example.org/report',
            fetched_at: null,
          },
        ],
      })
    )

    const card = container.querySelector(`[data-sara-chat-web-capture="${PDF_ASSET_ID}"]`)
    expect(card).toHaveAttribute('data-capture-kind', 'pdf')
    /* No page title: the domain names the card instead of an invented one. */
    expect(card?.querySelector('figcaption')?.textContent).toContain('example.org')
    for (const link of screen.getAllByRole('link', { name: 'Open in Files' })) {
      expect(link).toHaveAttribute('href', `/dam?asset=${PDF_ASSET_ID}`)
    }
    expect(mocks.fetchAssetFile).not.toHaveBeenCalled()
  })

  it('drops malformed captures and never renders one on a user turn', async () => {
    const malformed = renderTurn(
      transportRow({
        web_captures: [
          { kind: 'screenshot', asset_id: '../../secrets' },
          { kind: 'capture', asset_id: ASSET_ID },
          'not-an-object',
        ],
      })
    )
    expect(malformed.container.querySelector('[data-sara-chat-web-capture]')).toBeNull()
    malformed.unmount()

    const userTurn = renderTurn(transportRow({ role: 'user' }))
    expect(userTurn.container.querySelector('[data-sara-chat-web-capture]')).toBeNull()
    await waitFor(() => expect(mocks.fetchAssetFile).not.toHaveBeenCalled())
  })
})
