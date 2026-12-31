import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { KnowledgeAtomicReadGateway } from '../read-adapters/KnowledgeAtomicReadGateway'

/** The exact reader opens at most this many entries at once. */
const UNITS_PER_READ = 25

/** Whose data this request, turn or run works with, set by its entrance. Never taken from a request body. */
export const signedInReader = () => getDatabaseTenantContext()?.userId ?? null

/**
 * Which of these units the normal knowledge read shows this person, in the given order. It admits
 * every source of every unit; without a person nothing is shown. Stops once `wanted` are found.
 * `narrow` is a further condition that costs too much to run on units nobody will look at.
 */
export async function readableUnits(tenantId: string, userId: string | null, unitIds: string[], wanted = Infinity,
  narrow: (part: string[]) => Promise<string[]> = async (part) => part): Promise<string[]> {
  const found: string[] = []
  if (!userId) return found
  const gateway = new KnowledgeAtomicReadGateway()
  const ask = (ids: string[], sourceState: 'active' | 'inactive' = 'active') => gateway.read({ tenantId, userId, section: 'recent_changes', sourceState,
    recentChanges: { unitRefs: ids.map((id) => `atomic_unit:${id}`) } })
  for (let at = 0; at < unitIds.length && found.length < wanted; at += UNITS_PER_READ) {
    const part = await narrow(unitIds.slice(at, at + UNITS_PER_READ))
    if (!part.length) continue
    // A record at all means admitted, also one the reader only names (`lifecycle_notice`, a unit without a head).
    const read = await ask(part)
    const shown = new Set((read?.records ?? []).map((record) => record.ref))
    // Units whose source is gone have to be asked for by that: the rest once more.
    if (read?.sourceState.served === 'active' && read.sourceState.inactive_matching) {
      const rest = await ask(part.filter((id) => !shown.has(`atomic_unit:${id}`)), 'inactive')
      for (const record of rest?.records ?? []) shown.add(record.ref)
    }
    found.push(...part.filter((id) => shown.has(`atomic_unit:${id}`)))
  }
  return found.slice(0, wanted)
}
