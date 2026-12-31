import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import navigation from '../../../../../../messages/en/navigation.json'
import { SourcePeek } from '../SourcePeek'
import { chatMessagesEn, makeSource, renderWithChatMessages, type TestLocale } from './render'

const peekSource = makeSource({
  id: 'quote',
  ordinal: 6,
  kind: 'email',
  title: 'Verlängerung 2023 — Instandhaltung',
  url: '/emails/quote',
  excerpt: 'Die Instandhaltung geht mit dieser Verlängerung auf Sie über.',
})

function harness(source: typeof peekSource | null) {
  return (
    <>
      <button type="button">Row #6</button>
      <SourcePeek onClose={() => undefined} railOpen source={source} />
    </>
  )
}

describe('SourcePeek', () => {
  it('resizes even a short phone source and restores focus after dismissal', () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media === '(width < 768px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    try {
      const onClose = vi.fn()
      const source = { ...peekSource, excerpt: null, url: 'https://example.org/article' }
      const phone = (open: boolean) => (
        <NextIntlClientProvider locale="en" messages={{ chat: chatMessagesEn, navigation }} timeZone="Europe/Vienna">
          <button type="button">Citation</button>
          <SourcePeek source={open ? source : null} onClose={onClose} railOpen={false} />
        </NextIntlClientProvider>
      )
      const view = render(phone(false))
      const opener = screen.getByRole('button', { name: 'Citation' })
      opener.focus()
      view.rerender(phone(true))

      expect(screen.getByRole('dialog', { name: `Source 6 ${source.title}` })).toHaveFocus()
      expect(screen.getByRole('heading', { name: 'Source 6' })).toBeVisible()
      expect(screen.getByRole('heading', { name: source.title })).toBeVisible()
      expect(screen.getByRole('link', { name: 'Open the source' })).toHaveAttribute('href', source.url)
      const handle = screen.getByRole('slider', { name: 'Resize' })
      expect(handle).toHaveAttribute('aria-valuetext', 'Small')
      fireEvent.keyDown(handle, { key: 'ArrowUp' })
      expect(handle).toHaveAttribute('aria-valuetext', 'Medium')
      fireEvent.keyDown(handle, { key: 'End' })
      expect(handle).toHaveAttribute('aria-valuetext', 'Large')
      fireEvent.keyDown(handle, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledOnce()
      view.rerender(phone(false))
      expect(opener).toHaveFocus()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('is a modal dialog named by the source it shows', () => {
    renderWithChatMessages(harness(peekSource))

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(dialog).toHaveAccessibleName(/Verlängerung 2023 — Instandhaltung/)
    expect(dialog).toHaveAccessibleName(/Source 6/)
  })

  it('takes focus on open and returns it to the opener on close', () => {
    const view = renderWithChatMessages(harness(null))
    const opener = screen.getByRole('button', { name: 'Row #6' })
    opener.focus()

    view.rerender(harness(peekSource))
    expect(screen.getByRole('dialog')).toHaveFocus()

    view.rerender(harness(null))
    expect(opener).toHaveFocus()
  })

  it('closes on Escape', () => {
    const onClose = vi.fn()
    renderWithChatMessages(<SourcePeek onClose={onClose} railOpen source={peekSource} />)

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('traps Tab inside the panel in both directions', () => {
    const onOpenSource = vi.fn()
    renderWithChatMessages(
      <>
        <button type="button">Outside the peek</button>
        <SourcePeek
          onClose={() => undefined}
          onOpenSource={onOpenSource}
          railOpen
          source={peekSource}
        />
      </>
    )

    const dialog = screen.getByRole('dialog')
    const close = screen.getByRole('button', { name: 'Close' })
    const action = screen.getByRole('button', { name: 'Open the source' })

    action.focus()
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(close).toHaveFocus()

    close.focus()
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(action).toHaveFocus()

    expect(screen.getByRole('button', { name: 'Outside the peek' })).not.toHaveFocus()
  })

  it('offers the source destination only when one was given', () => {
    const onOpenSource = vi.fn()
    const view = renderWithChatMessages(
      <SourcePeek
        onClose={() => undefined}
        onOpenSource={onOpenSource}
        railOpen
        source={peekSource}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open the source' }))
    expect(onOpenSource).toHaveBeenCalledWith(peekSource)
    view.unmount()

    renderWithChatMessages(<SourcePeek onClose={() => undefined} railOpen source={peekSource} />)
    expect(screen.queryByRole('button', { name: 'Open the source' })).not.toBeInTheDocument()
  })

  it('translates the chrome and leaves the passage in its own language', () => {
    const passages: string[] = []
    const chrome: (string | null)[] = []

    for (const locale of ['en', 'de'] as TestLocale[]) {
      const view = renderWithChatMessages(
        <SourcePeek onClose={() => undefined} railOpen source={peekSource} />,
        { locale }
      )
      passages.push(screen.getByText(/Die Instandhaltung/).textContent ?? '')
      chrome.push(
        screen.getByRole('button', { name: /Schließen|Close/ }).getAttribute('aria-label')
      )
      view.unmount()
    }

    expect(passages[0]).toBe(passages[1])
    expect(chrome).toEqual(['Close', 'Schließen'])
  })

  it('says so when no passage was stored, rather than showing an empty box', () => {
    renderWithChatMessages(
      <SourcePeek
        onClose={() => undefined}
        railOpen
        source={makeSource({ id: 'bare', ordinal: 2, excerpt: null })}
      />
    )

    expect(screen.getByText('No passage was stored for this source.')).toBeInTheDocument()
  })

  it('names why the source is cited from its backend purpose', () => {
    renderWithChatMessages(
      <SourcePeek
        onClose={() => undefined}
        railOpen
        source={makeSource({ id: 'blocked', ordinal: 3, purpose: 'limitation' })}
      />
    )

    expect(screen.getByText('Recorded as not reachable')).toBeInTheDocument()
  })

  it('renders nothing at all while no source is selected', () => {
    renderWithChatMessages(<SourcePeek onClose={() => undefined} railOpen source={null} />)

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

it('does not display a machine reference as the source URL footer', () => {
  const rawUrl = 'asset:00000000-0000-4000-8000-000000000123'
  renderWithChatMessages(<SourcePeek onClose={() => undefined} railOpen source={makeSource({ title: 'Dokument', url: rawUrl })} />)
  expect(screen.getByRole('dialog')).toHaveAccessibleName(/Dokument/)
  expect(screen.queryByText(rawUrl)).not.toBeInTheDocument()
})
