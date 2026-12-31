import { ChatApiRequestError } from '@/lib/chat-queries'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export interface ChatNotebookLine {
  unit_id: string
  text: string
  observed_at: string
  thread_id: string
  author: 'sara'
  instruction_authority: false
}
export interface ChatNotebook {
  notes: ChatNotebookLine[]
  /** True when nothing in this page was lost; says nothing about notes beyond the page (see has_more). */
  complete: boolean
  omitted_count: number
  limitations: string[]
  /** More notes exist than this page holds; pass next_cursor as `after` to read them. */
  has_more?: boolean
  next_cursor?: string | null
  /** Notes stored for this thread (the page may hold fewer). */
  total_count?: number
}
export async function fetchChatNotebook(threadId: string, after?: string | null): Promise<ChatNotebook> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/chat/threads/${encodeURIComponent(threadId)}/notebook${
      after ? `?after=${encodeURIComponent(after)}` : ''
    }`,
    { headers: await getAuthHeaders(), cache: 'no-store' }
  )
  if (!response.ok) throw new Error(`Notebook request failed (${response.status})`)
  return response.json() as Promise<ChatNotebook>
}

export async function deleteChatNotebookLine(threadId: string, unitId: string): Promise<void> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/chat/threads/${encodeURIComponent(threadId)}/notebook/${encodeURIComponent(unitId)}`,
    {
      method: 'DELETE',
      headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: crypto.randomUUID() }),
    }
  )
  if (!response.ok) throw new ChatApiRequestError(
    `Notebook deletion failed (${response.status})`, response.status, await response.json().catch(() => null)
  )
}
