import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import chat from '../../../../../../messages/de/chat.json'
import { markOwnChat, toChatSourceViews } from '../../../data/chat-read-model'
import { MarkdownBody } from '../MarkdownBody'
import { orderedCitations } from '../view-models'

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

const sources = toChatSourceViews([
  { id: 'a', title: 'Mail von Nora', url: `${window.location.origin}/emails?message=1`, citation_number: 184 },
  { id: 'b', title: 'Fremde Seite', url: 'https://example.org/seite', citation_number: 177 },
  { id: 'c', title: 'Vorhaben ohne Link', url: null, entity_type: 'initiative', entity_id: 't', citation_number: 179 },
], true)

const show = (content: string, onOpenSource = vi.fn()) => ({
  onOpenSource,
  ...render(
    <NextIntlClientProvider locale="de" messages={{ chat }} timeZone="Europe/Vienna">
      <MarkdownBody content={content} sources={sources} onOpenSource={onOpenSource} />
    </NextIntlClientProvider>
  ),
})

afterEach(() => { cleanup(); push.mockClear() })

describe('source numbers in an answer', () => {
  it('leads from the number to the source: a page of the app here, another beside it', () => {
    const { container } = show('Nicht lesbar [184]. Unbekannt ist es [177][179].')
    const own = screen.getByRole('link', { name: 'Quelle 184' })
    expect(own).toHaveTextContent('[184]')
    fireEvent.click(own)
    expect(push).toHaveBeenCalledWith('/emails?message=1')
    const other = screen.getByRole('link', { name: 'Quelle 177' })
    expect(other).toHaveAttribute('href', 'https://example.org/seite')
    expect(other).toHaveAttribute('target', '_blank')
    expect(container.textContent).toContain('Nicht lesbar [184]. Unbekannt ist es [177][179].')
  })

  it('opens a source without a link in the app’s own view of it', () => {
    const { onOpenSource } = show('Siehe [179].')
    fireEvent.click(screen.getByRole('button', { name: 'Quelle 179' }))
    expect(onOpenSource).toHaveBeenCalledWith(expect.objectContaining({ title: 'Vorhaben ohne Link' }))
  })

  it('takes each number of a list, in tables too, and leaves every other bracket alone', () => {
    const { container } = show('Beide [184, 177] und [3].\n\n`[184]`\n\n| Wert | Quelle |\n| --- | --- |\n| 1 | [184] |')
    expect(screen.getAllByRole('link', { name: 'Quelle 184' })).toHaveLength(2)
    expect(screen.getByRole('link', { name: 'Quelle 177' })).toHaveTextContent('177')
    expect(container.textContent).toContain('Beide [184, 177] und [3].')
    expect(container.querySelector('code')?.textContent).toBe('[184]')
    expect(container.querySelector('code a')).toBeNull()
  })
})

describe('the conversation being read', () => {
  const chats = markOwnChat(toChatSourceViews([
    { id: 's', title: 'Dieser Chat', url: null, entity_type: 'chat_thread', entity_id: 'here', citation_number: 1 },
    { id: 'm', title: 'Nachricht hier', url: `${window.location.origin}/chat?conversation=here&message=9`, entity_type: 'chat_message', entity_id: '9', citation_number: 101 },
    { id: 'o', title: 'Ein anderer', url: null, entity_type: 'chat_thread', entity_id: 'there', citation_number: 2 },
  ], true), 'here')

  it('is neither numbered nor listed; another conversation is', () => {
    const { container } = render(
      <NextIntlClientProvider locale="de" messages={{ chat }} timeZone="Europe/Vienna">
        <MarkdownBody content={'Gefragt um 00:52 [1][101]. Belegt [2, 101] und [1].'} sources={chats} />
      </NextIntlClientProvider>
    )
    expect(container.textContent).toBe('Gefragt um 00:52. Belegt [2] und.')
    expect(screen.getByRole('link', { name: 'Quelle 2' })).toHaveAttribute('href', '/chat?conversation=there')
    expect(orderedCitations(chats).map((source) => source.title)).toEqual(['Ein anderer'])
  })
})
