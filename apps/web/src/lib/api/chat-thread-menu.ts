import type {
  ChatThreadDuplicateRequest,
  ChatThreadDuplicateResponse,
  ChatThreadOverview,
  ChatThreadTranscriptFormat,
} from '@sara/contracts'

import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

async function request(threadId: string, path: string, init?: RequestInit): Promise<Response> {
  const response = await authFetch(
    `${getApiBaseUrl()}/api/chat/threads/${encodeURIComponent(threadId)}/${path}`,
    { cache: 'no-store', ...init }
  )
  if (!response.ok) throw new Error(`Chat ${path} request failed (${response.status})`)
  return response
}

export async function fetchChatThreadOverview(threadId: string): Promise<ChatThreadOverview> {
  return (await request(threadId, 'overview')).json() as Promise<ChatThreadOverview>
}

/** The complete visible conversation, written by Core; what this tab has loaded may be only its end. */
function fetchTranscript(threadId: string, format: ChatThreadTranscriptFormat, locale: string) {
  return request(threadId, `transcript?format=${format}`, { headers: { 'X-User-Locale': locale } })
}

export async function fetchChatTranscriptText(threadId: string, locale: string): Promise<string> {
  return (await fetchTranscript(threadId, 'plain', locale)).text()
}

/** Saves the conversation as a Markdown file and returns the file's name. */
export async function downloadChatMarkdown(threadId: string, locale: string): Promise<string> {
  const response = await fetchTranscript(threadId, 'markdown', locale)
  const filename = attachmentName(response.headers.get('Content-Disposition')) ?? 'chat.md'
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  // Safari reads the file after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return filename
}

/** `filename*` carries umlauts, `filename` is the plain form beside it. */
export function attachmentName(disposition: string | null): string | null {
  const encoded = disposition?.match(/filename\*=UTF-8''([^;]+)/iu)?.[1]
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim())
    } catch {
      // Not decodable: the plain form follows.
    }
  }
  return disposition?.match(/filename="([^"]+)"/iu)?.[1] ?? null
}

export async function duplicateChatThread(
  threadId: string,
  input: ChatThreadDuplicateRequest
): Promise<ChatThreadDuplicateResponse> {
  const response = await request(threadId, 'duplicate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  return response.json() as Promise<ChatThreadDuplicateResponse>
}
