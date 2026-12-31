import { MemoryTypeRoute } from '@/components/settings/memory/MemoryTypeRoute'

/** Settings > Memory > You: Atomic Units attached to the authenticated user's subject. */
export default function MemoryUserPage() {
  return <MemoryTypeRoute objectType="user" />
}
