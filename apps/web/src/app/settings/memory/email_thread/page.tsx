import { MemoryTypeRoute } from '@/components/settings/memory/MemoryTypeRoute'

/** Settings > Memory > Email threads: threads that hold Atomic Units; `?object=<id>` opens one. */
export default function MemoryEmailThreadsPage() {
  return <MemoryTypeRoute objectType="email_thread" />
}
