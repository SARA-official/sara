import type { WorkItem, WorkItemStatus } from './index.js'

export type ProjectHealth = 'healthy' | 'degraded' | 'unavailable' | 'unknown'

export interface ProjectScope {
  readonly installationId: string
  readonly projectKey: string
}

export interface PortfolioFacetCounts {
  readonly sessions: number
  readonly decisions: number
  readonly blockers: number
  readonly milestones: number
}

export interface SourceConflictInput {
  readonly sourceKey: string
  readonly reason: string
}

export interface ProjectSnapshot {
  readonly scope: ProjectScope
  readonly read: boolean
  readonly unreadReason?: string
  readonly observedAtMs: number
  readonly maximumAgeMs: number
  readonly health: ProjectHealth
  readonly facets: PortfolioFacetCounts
  readonly sourceConflicts: readonly SourceConflictInput[]
  readonly items: readonly WorkItem[]
}

export interface PortfolioFilter {
  readonly projectKeys?: readonly string[]
  readonly statuses?: readonly WorkItemStatus[]
  readonly health?: readonly ProjectHealth[]
}

export interface PortfolioQuery {
  readonly installationId: string
  readonly nowMs: number
  readonly filter?: PortfolioFilter
}

export interface ProjectRollup {
  readonly scope: ProjectScope
  readonly read: boolean
  readonly unreadReason: string | null
  readonly observedAtMs: number
  readonly ageMs: number
  readonly stale: boolean
  readonly health: ProjectHealth
  readonly facets: PortfolioFacetCounts
  readonly sourceConflicts: readonly SourceConflictInput[]
  readonly byStatus: Readonly<Record<WorkItemStatus, number>>
  readonly counted: number
  readonly unmappedRawStatuses: readonly string[]
}

export interface PortfolioIdentityEvidence {
  readonly identity: string
  readonly projects: readonly string[]
}

export interface PortfolioIdentityConflict extends PortfolioIdentityEvidence {
  readonly reason: 'SOURCE_IDENTITY_CONTENT_MISMATCH' | 'SOURCE_IDENTITY_COLLISION'
}

const emptyCounts = (): Record<WorkItemStatus, number> => ({
  open: 0,
  in_progress: 0,
  blocked: 0,
  done: 0,
  unknown: 0,
})

const emptyFacets = (): PortfolioFacetCounts => ({
  sessions: 0,
  decisions: 0,
  blockers: 0,
  milestones: 0,
})

const selected = <T extends string>(value: T, allowlist: readonly T[] | undefined): boolean =>
  allowlist === undefined || allowlist.includes(value)

const itemMatches = (item: WorkItem, filter: PortfolioFilter | undefined): boolean =>
  selected(item.status.value, filter?.statuses)

export const rollUpProject = (
  snapshot: ProjectSnapshot,
  nowMs: number,
  filter?: PortfolioFilter
): ProjectRollup => {
  const seen = new Set<string>()
  const byStatus = emptyCounts()
  const unmapped = new Set<string>()
  for (const item of snapshot.items) {
    if (seen.has(item.id) || !itemMatches(item, filter)) continue
    seen.add(item.id)
    byStatus[item.status.value] += 1
    if (item.status.value === 'unknown') unmapped.add(item.rawStatus)
  }
  const ageMs = Math.max(0, nowMs - snapshot.observedAtMs)
  return {
    scope: snapshot.scope,
    read: snapshot.read,
    unreadReason: snapshot.unreadReason ?? null,
    observedAtMs: snapshot.observedAtMs,
    ageMs,
    stale: ageMs > snapshot.maximumAgeMs,
    health: snapshot.health,
    facets: snapshot.facets,
    sourceConflicts: snapshot.sourceConflicts,
    byStatus,
    counted: seen.size,
    unmappedRawStatuses: [...unmapped].sort(),
  }
}

const refKey = (source: string, externalId: string): string =>
  `${source}:${Buffer.byteLength(externalId, 'utf8')}:${externalId}`

const fallbackIdentity = (scope: ProjectScope, item: WorkItem): string =>
  `local:${scope.projectKey}:${Buffer.byteLength(item.id, 'utf8')}:${item.id}`

const itemFingerprint = (item: WorkItem): string =>
  JSON.stringify({
    title: item.title.value,
    status: item.status.value,
    rawStatus: item.rawStatus,
    type: item.type?.value ?? null,
    severity: item.severity?.value ?? null,
    priority: item.priority?.value ?? null,
    links: [...(item.links ?? [])]
      .map(({ url, label, source }) => ({ url, label, source }))
      .sort((left, right) => left.url.localeCompare(right.url, 'en')),
  })

interface CanonicalItem {
  readonly identity: string
  readonly fingerprint: string
  readonly status: WorkItemStatus
  readonly projects: Set<string>
  conflicted: boolean
}

export interface PortfolioTotals {
  readonly installationId: string
  readonly projects: readonly ProjectRollup[]
  readonly byStatus: Readonly<Record<WorkItemStatus, number>>
  readonly facets: PortfolioFacetCounts
  readonly counted: number
  readonly unreadProjects: readonly string[]
  readonly staleProjects: readonly string[]
  readonly unhealthyProjects: readonly string[]
  readonly scopeDenials: readonly string[]
  readonly sourceConflicts: readonly string[]
  readonly duplicates: readonly PortfolioIdentityEvidence[]
  readonly identityConflicts: readonly PortfolioIdentityConflict[]
  readonly statusFilterNarrowsCompletion: boolean
}

/** Pure portfolio composition: no clock, database, network, or UI ownership. */
export const portfolioTotals = (
  snapshots: readonly ProjectSnapshot[],
  query: PortfolioQuery
): PortfolioTotals => {
  const scopeDenials = snapshots
    .filter(({ scope }) => scope.installationId !== query.installationId)
    .map(({ scope }) => `${scope.installationId}/${scope.projectKey}`)
    .sort()
  const selectedSnapshots = snapshots.filter(
    ({ scope, health }) =>
      scope.installationId === query.installationId &&
      selected(scope.projectKey, query.filter?.projectKeys) &&
      selected(health, query.filter?.health)
  )
  const projects = selectedSnapshots.map((snapshot) =>
    rollUpProject(snapshot, query.nowMs, query.filter)
  )
  const byStatus = emptyCounts()
  const facets = { ...emptyFacets() }
  const byReference = new Map<string, CanonicalItem>()
  const canonical = new Set<CanonicalItem>()
  const duplicates = new Map<string, PortfolioIdentityEvidence>()
  const conflicts = new Map<string, PortfolioIdentityConflict>()

  for (const [index, snapshot] of selectedSnapshots.entries()) {
    const project = projects[index]!
    if (!project.read || project.stale) continue
    facets.sessions += project.facets.sessions
    facets.decisions += project.facets.decisions
    facets.blockers += project.facets.blockers
    facets.milestones += project.facets.milestones
    const localIds = new Set<string>()
    for (const item of snapshot.items) {
      if (localIds.has(item.id) || !itemMatches(item, query.filter)) continue
      localIds.add(item.id)
      const refs = item.refs.map(({ source, externalId }) => refKey(source, externalId)).sort()
      const matches = [
        ...new Set(refs.map((ref) => byReference.get(ref)).filter((entry) => entry !== undefined)),
      ]
      if (matches.length > 1) {
        const identity = refs[0] ?? fallbackIdentity(snapshot.scope, item)
        conflicts.set(identity, {
          identity,
          projects: [snapshot.scope.projectKey],
          reason: 'SOURCE_IDENTITY_COLLISION',
        })
        continue
      }
      const existing = matches[0]
      const fingerprint = itemFingerprint(item)
      if (existing !== undefined) {
        existing.projects.add(snapshot.scope.projectKey)
        if (existing.fingerprint !== fingerprint) {
          if (!existing.conflicted) {
            byStatus[existing.status] -= 1
            existing.conflicted = true
          }
          conflicts.set(existing.identity, {
            identity: existing.identity,
            projects: [...existing.projects].sort(),
            reason: 'SOURCE_IDENTITY_CONTENT_MISMATCH',
          })
        } else if (!existing.conflicted) {
          duplicates.set(existing.identity, {
            identity: existing.identity,
            projects: [...existing.projects].sort(),
          })
        }
        for (const ref of refs) byReference.set(ref, existing)
        continue
      }
      const entry: CanonicalItem = {
        identity: refs[0] ?? fallbackIdentity(snapshot.scope, item),
        fingerprint,
        status: item.status.value,
        projects: new Set([snapshot.scope.projectKey]),
        conflicted: false,
      }
      canonical.add(entry)
      for (const ref of refs) byReference.set(ref, entry)
      byStatus[entry.status] += 1
    }
  }

  const statuses = query.filter?.statuses
  return {
    installationId: query.installationId,
    projects,
    byStatus,
    facets,
    counted: [...canonical].filter(({ conflicted }) => !conflicted).length,
    unreadProjects: projects.filter(({ read }) => !read).map(({ scope }) => scope.projectKey),
    staleProjects: projects.filter(({ stale }) => stale).map(({ scope }) => scope.projectKey),
    unhealthyProjects: projects
      .filter(({ health }) => health !== 'healthy')
      .map(({ scope }) => scope.projectKey),
    scopeDenials,
    sourceConflicts: projects
      .flatMap((project) =>
        project.sourceConflicts.map(
          ({ sourceKey, reason }) => `${project.scope.projectKey}:${sourceKey}:${reason}`
        )
      )
      .sort(),
    duplicates: [...duplicates.values()].sort((left, right) =>
      left.identity.localeCompare(right.identity, 'en')
    ),
    identityConflicts: [...conflicts.values()].sort((left, right) =>
      left.identity.localeCompare(right.identity, 'en')
    ),
    statusFilterNarrowsCompletion:
      statuses !== undefined && new Set(statuses).size < Object.keys(emptyCounts()).length,
  }
}

export type PortfolioCompletion =
  | { readonly ratio: number; readonly done: number; readonly counted: number }
  | { readonly ratio: null; readonly blockedBy: readonly string[] }

export const portfolioCompletion = (totals: PortfolioTotals): PortfolioCompletion => {
  const blockedBy: string[] = []
  for (const projectKey of totals.unreadProjects)
    blockedBy.push(`project ${projectKey} could not be read`)
  for (const projectKey of totals.staleProjects) blockedBy.push(`project ${projectKey} is stale`)
  for (const projectKey of totals.unhealthyProjects)
    blockedBy.push(`project ${projectKey} health is not healthy`)
  if (totals.scopeDenials.length > 0)
    blockedBy.push(
      `${totals.scopeDenials.length} project snapshot(s) were outside the installation scope`
    )
  if (totals.sourceConflicts.length > 0)
    blockedBy.push(`${totals.sourceConflicts.length} source conflict(s) remain unresolved`)
  if (totals.identityConflicts.length > 0)
    blockedBy.push(
      `${totals.identityConflicts.length} cross-project identity conflict(s) remain unresolved`
    )
  if (totals.byStatus.unknown > 0)
    blockedBy.push(
      `${totals.byStatus.unknown} item(s) carry a status no vocabulary maps; they are neither done nor open`
    )
  if (totals.statusFilterNarrowsCompletion)
    blockedBy.push('the status filter narrows the completion denominator')
  if (totals.counted === 0) blockedBy.push('nothing was counted')
  if (blockedBy.length > 0) return { ratio: null, blockedBy }
  return {
    ratio: totals.byStatus.done / totals.counted,
    done: totals.byStatus.done,
    counted: totals.counted,
  }
}
