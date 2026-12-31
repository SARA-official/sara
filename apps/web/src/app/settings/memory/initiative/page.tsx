import { MemoryTypeRoute } from '@/components/settings/memory/MemoryTypeRoute'

/** Settings > Memory > Initiatives: initiatives that hold Atomic Units; `?object=<id>` opens one. */
export default function MemoryInitiativesPage() {
  return <MemoryTypeRoute objectType="initiative" />
}
