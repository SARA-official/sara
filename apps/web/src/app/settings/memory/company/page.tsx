import { MemoryTypeRoute } from '@/components/settings/memory/MemoryTypeRoute'

/** Settings > Memory > Companies: companies that hold Atomic Units; `?object=<id>` opens one. */
export default function MemoryCompaniesPage() {
  return <MemoryTypeRoute objectType="company" />
}
