import { MemoryTypeRoute } from '@/components/settings/memory/MemoryTypeRoute'

/** Settings > Memory > Chat threads: threads that hold Atomic Units; `?object=<id>` opens one. */
export default function MemoryChatThreadsPage() {
  return <MemoryTypeRoute objectType="chat_thread" />
}
