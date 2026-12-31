import type { Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { readDevelopmentEvidence, type DevelopmentEvidence } from '../../../db/operations/developmentEvidence'
import { isDevelopmentHistoryLabel } from '../../../services/atomic-units/AtomicLabelRegistry'
import type { KnowledgeProof } from './knowledgeState'

function path(id: string) { return 'atomic_unit:' + id }

// Resolving an issue requires both directions of the same scoped replacement. A work report
// or a later statement with similar wording cannot stand in for the actual fix.
function linked(original: DevelopmentEvidence, next: DevelopmentEvidence) {
  if (original.id === next.id || original.subject !== next.subject || original.scope !== next.scope ||
      !original.effective || !original.changed) return false
  if (original.label === 'dev.rule') return next.label === original.label &&
    Array.isArray(next.targets) && next.targets.includes(original.id)
  if (original.label !== 'dev.issue') return true
  return original.kind === 'issue' && original.event === original.issue && next.label === 'dev.issue' &&
    next.kind === 'fix' && next.issue === original.issue && Array.isArray(next.targets) && next.targets.includes(original.id)
}

export function developmentProofs(rows: ReadonlyMap<string, DevelopmentEvidence>) {
  const proofs = new Map<string, KnowledgeProof>()
  for (const row of rows.values()) {
    if (row.state !== 'active' && row.state !== 'superseded') continue
    const next = row.state === 'superseded' && row.successor ? rows.get(row.successor) : undefined
    const replacement = next && linked(row, next) ? {
      readPath: path(next.id), effectiveAt: row.effective, recordedAt: row.changed,
    } : undefined
    // A supported ledger entry can attest to an agent's report without proving
    // the reported condition. Preserve the author's classification on recheck.
    const kind = row.label === 'dev.rule' && row.kind === 'rolenote' && row.authorKind === 'agent' ? 'report'
      : row.label === 'dev.finding' ? 'event'
      : row.label === 'dev.issue' && (row.kind === 'issue' || row.kind === 'fix') ? row.kind : 'state'
    proofs.set(path(row.id), {
      kind, lifecycle: row.state, currentHead: row.current, validNow: row.valid,
      observedAt: row.observed, recordedAt: row.recorded,
      qualification: row.disputed ? 'disputed' : undefined,
      replacement,
      // Only the stored observation date makes a record history. The time of this check never does.
      ...(isDevelopmentHistoryLabel(row.label) && Number.isFinite(Date.parse(row.observed)) ? { historical: true } : {}),
      author: row.authorKind === 'owner' ? 'owner' : 'agent',
      ...(row.label === 'dev.rule' ? { rule: true, replacesRule: !!row.targets?.length } : {}),
      support: replacement && next ? [...new Set([...row.support, ...next.support])] : row.support,
    })
  }
  return proofs
}

// Only the authenticated provider supplies read paths. Unknown paths remain unproved, so a
// malformed reference never discards valid siblings or becomes a SQL cast error.
export function developmentIds(paths: readonly string[]) {
  return paths.flatMap(readPath => {
    const match = /^atomic_unit:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(readPath)
    return match ? [match[1]!] : []
  })
}

export async function readDevelopmentProofs(
  tx: Transaction<Database>, actor: Parameters<typeof readDevelopmentEvidence>[1],
  entries: readonly { readPath: string }[],
) {
  const ids = developmentIds(entries.map(entry => entry.readPath))
  const rows = await readDevelopmentEvidence(tx, actor, ids)
  return rows && developmentProofs(rows)
}
