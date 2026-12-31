import { MemoryTypeRoute } from '@/components/settings/memory/MemoryTypeRoute'

/** Settings > Memory > SARA: working notes attached to the authenticated workspace. */
export default function MemorySaraPage() {
  return <MemoryTypeRoute objectType="tenant" />
}
