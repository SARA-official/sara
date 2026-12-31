import { fetchChatThreadOverview } from '@/lib/api/chat-thread-menu'
import { chatQueryKeys } from '@/lib/chat-queries'

/** What the menu's status shows. Its button asks for it already as the finger comes down. */
export const chatOverviewQuery = (id: string | null) => ({
  queryKey: [...chatQueryKeys.thread(id ?? ''), 'overview'],
  queryFn: () => fetchChatThreadOverview(id!),
})
