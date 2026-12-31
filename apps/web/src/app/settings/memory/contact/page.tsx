import { MemoryTypeRoute } from '@/components/settings/memory/MemoryTypeRoute'

/** Settings > Memory > Contacts: contacts that hold Atomic Units; `?object=<id>` opens one. */
export default function MemoryContactsPage() {
  return <MemoryTypeRoute objectType="contact" />
}
