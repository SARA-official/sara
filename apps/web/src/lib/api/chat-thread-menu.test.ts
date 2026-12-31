import { afterEach, expect, it, vi } from 'vitest'

const authFetch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth-utils', () => ({ authFetch }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'http://core.test' }))
import { copyLoadingTextToClipboard } from '../clipboard'
import { attachmentName, downloadChatMarkdown, fetchChatTranscriptText } from './chat-thread-menu'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

it('reads the file name with its umlauts, the plain one beside it, or none', () => {
  expect(attachmentName(`attachment; filename="Angebote.md"; filename*=UTF-8''J%C3%A4nner%202027.md`)).toBe('Jänner 2027.md')
  expect(attachmentName('attachment; filename="Angebote.md"')).toBe('Angebote.md')
  expect(attachmentName(`attachment; filename="Angebote.md"; filename*=UTF-8''%E4`)).toBe('Angebote.md')
  expect(attachmentName(null)).toBeNull()
})

it('asks Core for the whole conversation in the reader’s language and refuses an error page as text', async () => {
  authFetch.mockResolvedValueOnce(new Response('Alles'))
  await expect(fetchChatTranscriptText('a b', 'de')).resolves.toBe('Alles')
  expect(authFetch).toHaveBeenCalledWith('http://core.test/api/chat/threads/a%20b/transcript?format=plain',
    expect.objectContaining({ headers: { 'X-User-Locale': 'de' } }))
  authFetch.mockResolvedValueOnce(new Response('nope', { status: 404 }))
  await expect(fetchChatTranscriptText('a', 'de')).rejects.toThrow('404')
})

it('saves the Markdown under Core’s name', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }))
  const saved = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect([this.download, this.href]).toEqual(['Angebote.md', 'blob:x'])
  })
  authFetch.mockResolvedValueOnce(new Response('# x', { headers: { 'Content-Disposition': 'attachment; filename="Angebote.md"' } }))
  await expect(downloadChatMarkdown('a', 'de')).resolves.toBe('Angebote.md')
  expect(saved).toHaveBeenCalledOnce()
})

it('gives the clipboard a promise before the text has arrived', async () => {
  const write = vi.fn(async (items: Array<{ parts: Record<string, Promise<Blob>> }>) => { await items[0].parts['text/plain'] })
  vi.stubGlobal('ClipboardItem', class { constructor(readonly parts: Record<string, Promise<Blob>>) {} })
  vi.stubGlobal('navigator', { clipboard: { write } })
  let arrive = (_: string) => {}
  const copied = copyLoadingTextToClipboard(new Promise<string>((resolve) => { arrive = resolve }))
  expect(write).toHaveBeenCalledOnce()
  arrive('Alles')
  await copied
  expect(await write.mock.calls[0][0][0].parts['text/plain']).toMatchObject({ size: 5, type: 'text/plain' })
})
