import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatThreadOverview } from '@sara/contracts'

import chat from '../../../../../../messages/de/chat.json'
import navigation from '../../../../../../messages/de/navigation.json'
import { expectNoAxeViolations } from '../../../../../../test/a11y/axe'
import { ChatHeaderMenu } from '../ChatHeaderMenu'
import type { ChatList } from '../chat-list'
import { ChatMenu, type ChatMenuProps, type ChatMenuStep, type ChatMenuSubject } from '../ChatMenu'

const mocks = vi.hoisted(() => ({
  overview: vi.fn(), text: vi.fn(), markdown: vi.fn(), duplicate: vi.fn(), copy: vi.fn(), push: vi.fn(), toast: vi.fn(), notebook: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: mocks.toast }) }))
vi.mock('@/lib/clipboard', () => ({ copyLoadingTextToClipboard: mocks.copy }))
vi.mock('@/lib/chat-queries', () => ({ chatQueryKeys: { threads: ['chat', 'threads'], thread: (id: string) => ['chat', 'threads', id] } }))
vi.mock('@/lib/locale-cookie', () => ({ resolveClientTimezone: () => 'Europe/Vienna' }))
vi.mock('@/lib/api/chat-notebook', () => ({ fetchChatNotebook: mocks.notebook, deleteChatNotebookLine: vi.fn() }))
vi.mock('@/lib/api/chat-thread-menu', () => ({
  fetchChatThreadOverview: mocks.overview, fetchChatTranscriptText: mocks.text, downloadChatMarkdown: mocks.markdown, duplicateChatThread: mocks.duplicate,
}))

const RUN: NonNullable<ChatThreadOverview['latest_run']> = {
  run_id: 'r', model_label: 'DeepSeek V4 Pro', reasoning_effort: 'high', context_used_tokens: 84_000,
  context_window_tokens: 1_000_000, context_used_percent: 8.4, cached_input_tokens: 72_000,
}
const overview = (over: Partial<ChatThreadOverview> = {}): ChatThreadOverview => ({
  thread_id: 'one', first_run_at: '2026-12-29T12:41:00Z', last_run_at: '2026-12-29T12:52:00Z', latest_run: RUN, notebook_count: 4, ...over,
})
const CHAT: ChatMenuSubject = { id: 'one', title: 'Offene Angebote', owned: true, shared: false, archived: false, empty: false }
const chats = (over: Partial<ChatList> = {}): ChatList => ({
  organizationSupported: true, pins: [], placements: [],
  folders: [{ id: 'f2', name: 'Kunden', position: 1, deleted_at: null }, { id: 'f1', name: 'Angebote', position: 0, deleted_at: null }],
  rowActions: { onRename: vi.fn(), onRestore: vi.fn() },
  onRemoveThread: vi.fn(), onShareThread: vi.fn(async () => undefined), organizeThread: vi.fn(async () => undefined),
  createFolder: vi.fn(async (name: string) => ({ id: 'f9', name })), ...over,
})

const wrap = (node: ReactNode) => (
  <NextIntlClientProvider locale="de" messages={{ chat, navigation }} timeZone="Europe/Vienna">
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>
  </NextIntlClientProvider>
)
function show(over: Partial<ChatMenuProps> = {}) {
  const props = { chat: CHAT, list: chats(), onRename: vi.fn(), onClose: vi.fn(), ...over }
  function Host() {
    const [step, setStep] = useState<ChatMenuStep>('menu')
    return <ChatMenu {...props} step={step} onStepChange={setStep} />
  }
  return { ...props, ...render(wrap(<Host />)) }
}
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const names = () => screen.getAllByRole('button').map((node) => node.textContent)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.overview.mockResolvedValue(overview())
  mocks.copy.mockResolvedValue(undefined)
  mocks.notebook.mockResolvedValue({ notes: [], complete: true, omitted_count: 0, limitations: [] })
})
afterEach(cleanup)

describe('ChatMenu status', () => {
  it('says what the last run stored, in the words and order of the template', async () => {
    show()
    const status = screen.getByRole('region', { name: 'Kontext und Läufe' })
    await within(status).findByText('84.000 von 1 Mio. Token')
    expect(status.textContent?.replace(/\s/gu, ' ')).toBe(
      '84.000 von 1 Mio. Token8 %72.000 aus dem Cache12.000 neuModellDeepSeek V4 ProDenkenHochLäufe29.12., 13:41 bis 13:52')
    expect(within(status).getByRole('img').getAttribute('aria-label'))
      .toBe('Kontext: aus dem Cache: 72000 (7%), neu: 12000 (1%), frei: 916000 (92%)')
    expect(button(/Scratchpad/)).toHaveTextContent('Scratchpad4')
  })

  it.each([
    [{ first_run_at: '2026-12-12T08:14:00Z' }, '12.12. bis 29.12.2026'],
    [{ first_run_at: '2025-12-30T08:14:00Z' }, '30.12.2025 bis 29.12.2026'],
    [{ first_run_at: '2026-12-29T12:52:00Z' }, '29.12., 13:52'],
  ])('shortens the runs %j', async (over, text) => {
    mocks.overview.mockResolvedValue(overview(over))
    show()
    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it('never turns an unknown value into a number', async () => {
    mocks.overview.mockResolvedValue(overview({
      latest_run: { ...RUN, model_label: null, reasoning_effort: null, cached_input_tokens: null },
    }))
    show()
    expect(await screen.findByText('Wie viel davon aus dem Cache kam, ist nicht erfasst.')).toBeInTheDocument()
    // No recorded level is not "off": it is said as unknown, on the line that was there while reading.
    expect(screen.getByText('Modell').nextElementSibling).toHaveTextContent('Nicht erfasst')
    expect(screen.getByText('Denken').nextElementSibling).toHaveTextContent('Nicht erfasst')
    expect(screen.queryByText(/ neu$/)).toBeNull()

    cleanup()
    mocks.overview.mockResolvedValue(overview({ latest_run: { ...RUN, reasoning_effort: 'none' } }))
    show()
    expect((await screen.findByText('Aus')).previousElementSibling).toHaveTextContent('Denken')

    cleanup()
    mocks.overview.mockResolvedValue(overview({ latest_run: { ...RUN, context_used_tokens: null, context_used_percent: null, cached_input_tokens: null } }))
    show()
    expect(await screen.findByText('Noch keine Zahlen')).toBeInTheDocument()
    expect(screen.getByText('Sie kommen mit der nächsten Antwort.')).toBeInTheDocument()
    expect(screen.queryByText(/%/)).toBeNull()
  })

  it('has no numbers for a new chat, asks for none, and leaves only the scratchpad to open', async () => {
    show({ chat: { ...CHAT, id: null, title: '', empty: true }, configured: { model: 'DeepSeek V4 Pro', thinking: 'Hoch' } })
    expect(screen.getByText('Noch keine Zahlen')).toBeInTheDocument()
    expect(screen.getByText('Sie kommen mit der ersten Antwort.')).toBeInTheDocument()
    expect(screen.getByText('DeepSeek V4 Pro')).toBeInTheDocument()
    expect(mocks.overview).not.toHaveBeenCalled()
    expect(screen.getAllByRole('button').filter((node) => !(node as HTMLButtonElement).disabled).map((node) => node.textContent)).toEqual(['Scratchpad0'])
    fireEvent.click(button(/Scratchpad/))
    expect(await screen.findByText('Noch kein Scratchpad-Inhalt')).toBeInTheDocument()
    expect(mocks.notebook).not.toHaveBeenCalled()
  })

  it('says that the numbers failed and reads them again', async () => {
    mocks.overview.mockRejectedValueOnce(new Error('500'))
    show()
    expect(await screen.findByText('Die Zahlen konnten nicht geladen werden.')).toBeInTheDocument()
    expect(screen.queryByText('Noch keine Zahlen')).toBeNull()
    fireEvent.click(button('Erneut laden'))
    expect(await screen.findByText('84.000 von 1 Mio. Token')).toBeInTheDocument()
  })
})

describe('ChatMenu actions', () => {
  it('offers the tiles, the rows, and archive and delete last; sharing is not among them', async () => {
    const { container } = show()
    await screen.findByText('84.000 von 1 Mio. Token')
    expect(names()).toEqual(['Umbenennen', 'Anheften', 'Ordner', 'Kopieren', 'Duplizieren', 'Als Markdown laden', 'Scratchpad4', 'Archivieren', 'Löschen'])
    await expectNoAxeViolations(container)
  })

  it('keeps a way out for a chat that is shared, and none of the owner’s actions for a colleague', () => {
    const { list } = show({ chat: { ...CHAT, shared: true } })
    fireEvent.click(button('Nicht mehr teilen'))
    expect(list!.onShareThread).toHaveBeenCalledWith('one', true)
    cleanup()
    show({ chat: { ...CHAT, shared: true, owned: false } })
    expect(names()).toEqual(['Anheften', 'Ordner', 'Kopieren', 'Duplizieren', 'Als Markdown laden', 'Scratchpad'])
  })

  it('brings an archived chat back instead of archiving it, and does without tables that are not there', () => {
    const list = chats({ organizationSupported: false })
    show({ chat: { ...CHAT, archived: true }, list })
    expect(names()).toEqual(['Umbenennen', 'Kopieren', 'Duplizieren', 'Als Markdown laden', 'Scratchpad', 'Aus dem Archiv holen', 'Löschen'])
    fireEvent.click(button('Aus dem Archiv holen'))
    expect(list.rowActions.onRestore).toHaveBeenCalledWith('one')
  })

  it('only reads the workspace’s own conversation', () => {
    show({ chat: { ...CHAT, fixed: true }, list: null })
    expect(names()).toEqual(['Kopieren', 'Als Markdown laden', 'Scratchpad'])
  })

  it('archives and deletes by the name the reader sees', () => {
    const { list, onClose } = show()
    fireEvent.click(button('Archivieren'))
    expect(list!.onRemoveThread).toHaveBeenLastCalledWith('one', 'archived', 'Offene Angebote')
    fireEvent.click(button('Löschen'))
    expect(list!.onRemoveThread).toHaveBeenLastCalledWith('one', 'deleted', 'Offene Angebote')
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('says pinned only when it is', async () => {
    const list = chats()
    show({ list })
    fireEvent.click(button('Anheften'))
    expect(list.organizeThread).toHaveBeenCalledWith('one', { pinned: true })
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith({ variant: 'success', title: 'Angeheftet' }))
    cleanup()
    mocks.toast.mockClear()
    show({ list: chats({ pins: [{ thread_id: 'one', pinned_at: '' }], organizeThread: vi.fn(async () => { throw new Error('409') }) }) })
    fireEvent.click(button('Loslösen'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith({ variant: 'destructive', title: 'Die Änderung konnte nicht gespeichert werden.' }))
  })

  it('makes a new folder where the chat is filed, also as the first one', async () => {
    const list = chats({ folders: [] })
    const { onClose } = show({ list })
    fireEvent.click(button('Ordner'))
    fireEvent.click(button('Neuer Ordner'))
    const field = screen.getByRole('textbox', { name: 'Ordnername' })
    expect(field).toHaveFocus()
    fireEvent.change(field, { target: { value: '  Angebote 2027 ' } })
    fireEvent.submit(field.closest('form')!)
    expect(list.createFolder).toHaveBeenCalledWith('Angebote 2027')
    expect(onClose).toHaveBeenCalled()
    await waitFor(() => expect(list.organizeThread).toHaveBeenCalledWith('one', { folder_id: 'f9' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith({ variant: 'success', title: 'Verschoben nach „Angebote 2027“' }))
  })

  it('keeps the lines of the status while the numbers are read and after, whatever was recorded', async () => {
    mocks.overview.mockResolvedValue(overview({ latest_run: { ...RUN, model_label: null, reasoning_effort: null } }))
    show()
    const terms = () => [...screen.getByRole('region', { name: 'Kontext und Läufe' }).querySelectorAll('dt')].map((node) => node.textContent)
    expect(terms()).toEqual(['Modell', 'Denken', 'Läufe'])
    await waitFor(() => expect(screen.getAllByText('Nicht erfasst')).toHaveLength(2))
    expect(terms()).toEqual(['Modell', 'Denken', 'Läufe'])
  })

  it('files the chat in a second step and comes back to the tile that led there', async () => {
    const list = chats({ placements: [{ thread_id: 'one', folder_id: 'f2' }] })
    show({ list })
    fireEvent.click(button('Ordner'))
    expect(screen.getByRole('heading', { name: 'In Ordner verschieben' })).toHaveFocus()
    expect(names()).toEqual(['', 'Angebote', 'Kunden', 'Neuer Ordner', 'Aus Ordner entfernen'])
    expect(button('Kunden')).toHaveAttribute('aria-current', 'true')
    fireEvent.click(button('Zurück zum Menü'))
    expect(button('Ordner')).toHaveFocus()
    fireEvent.click(button('Ordner'))
    fireEvent.click(button('Angebote'))
    expect(list.organizeThread).toHaveBeenCalledWith('one', { folder_id: 'f1' })
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith({ variant: 'success', title: 'Verschoben nach „Angebote“' }))
  })

  it('hands the clipboard the text while it is still loading, inside the tap', async () => {
    let arrive = (_: string) => {}
    const loading = new Promise<string>((resolve) => { arrive = resolve })
    mocks.text.mockReturnValue(loading)
    mocks.copy.mockImplementation(async (text: Promise<string>) => { await text })
    show()
    fireEvent.click(button('Kopieren'))
    expect(mocks.text).toHaveBeenCalledWith('one', 'de')
    expect(mocks.copy).toHaveBeenCalledWith(loading)
    expect(mocks.toast).not.toHaveBeenCalled()
    await act(async () => arrive('Alles'))
    expect(mocks.toast).toHaveBeenCalledWith({ variant: 'success', title: 'Inhalt kopiert' })
  })

  it('opens the copy it made, and leaves a reader alone who has moved on', async () => {
    mocks.duplicate.mockResolvedValue({ id: 'two', title: 'x' })
    const onOpenChat = vi.fn()
    show({ onOpenChat })
    fireEvent.click(button('Duplizieren'))
    expect(mocks.duplicate).toHaveBeenCalledWith('one', { title: 'Offene Angebote (Kopie)', idempotency_key: expect.any(String) })
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/chat?conversation=two', { scroll: false }))
    expect(onOpenChat).toHaveBeenCalledOnce()
    expect(mocks.toast).toHaveBeenCalledWith({ variant: 'success', title: 'Kopie geöffnet' })

    mocks.push.mockClear()
    fireEvent.click(button('Duplizieren'))
    window.history.pushState(null, '', '/chat?conversation=elsewhere')
    await waitFor(() => expect(mocks.toast).toHaveBeenLastCalledWith({ variant: 'success', title: 'Kopie erstellt' }))
    expect(mocks.push).not.toHaveBeenCalled()
    window.history.pushState(null, '', '/')
  })

  it('names the file it saved', async () => {
    mocks.markdown.mockResolvedValue('Offene-Angebote.md')
    show()
    fireEvent.click(button('Als Markdown laden'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith({ variant: 'success', title: 'Offene-Angebote.md geladen' }))
  })
})

describe('ChatHeaderMenu', () => {
  const slots = () => {
    const host = document.createElement('div')
    host.innerHTML = '<div data-sara-header-actions></div><div data-sara-header-edit></div><div data-sara-bar-actions></div><div data-sara-bar-edit></div>'
    document.body.append(host)
    return host
  }
  afterEach(() => { cleanup(); document.body.replaceChildren() })
  const label = 'Aktionen für die Unterhaltung: Offene Angebote'

  it('stands in both bars, and the phone’s button opens it as a drawer as high as its content', async () => {
    const host = slots()
    render(wrap(<ChatHeaderMenu chat={CHAT} list={chats()} />))
    expect(await screen.findAllByRole('button', { name: label })).toHaveLength(2)
    fireEvent.click(within(host.querySelector<HTMLElement>('[data-sara-bar-actions]')!).getByRole('button'))
    const drawer = screen.getByRole('dialog', { name: label })
    expect(drawer).toHaveAttribute('data-fit', 'content')
    expect(within(drawer).getByRole('button', { name: 'Löschen' })).toBeInTheDocument()
  })

  it('turns the title of the bar it was opened from into a field with the focus in it', async () => {
    const host = slots()
    const list = chats()
    render(wrap(<ChatHeaderMenu chat={CHAT} list={list} />))
    await screen.findAllByRole('button', { name: label })
    fireEvent.click(within(host.querySelector<HTMLElement>('[data-sara-bar-actions]')!).getByRole('button'))
    fireEvent.click(button('Umbenennen'))
    // At once, not after an effect: the phone opens its keyboard only for a focus inside the tap.
    const field = within(host.querySelector<HTMLElement>('[data-sara-bar-edit]')!).getByRole('textbox', { name: 'Titel der Unterhaltung' })
    expect(field).toHaveFocus()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(host.querySelector('[data-sara-header-edit]')).toBeEmptyDOMElement()
    fireEvent.change(field, { target: { value: 'Angebote im Dezember' } })
    fireEvent.submit(field.closest('form')!)
    expect(list.rowActions.onRename).toHaveBeenCalledWith('one', 'Angebote im Dezember')
    expect(host.querySelector('[data-sara-bar-edit]')).toBeEmptyDOMElement()
  })
})
