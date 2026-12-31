// Server-side state for one broker read. Only the search provider chooses entries and their order.
type Reader = Readonly<{ tenantId: string; workspace: string; userId: string }>
type Request = Readonly<{
  user: Reader
  question: string
  area: string
  view: 'current' | 'search' | 'changes' | 'history'
  runId: string
  revision: string
}>

// The broker owns the confirmed position, including progress across direct and SDK calls.
type Position = Readonly<{
  request: Request
  token: string
  through: number
  delivered?: number
  incomplete: boolean
  resolvedIssues: readonly string[]
}>
type Page = {
  entries: readonly { readPath: string }[]
  next: string | null
  revision: string
  sliceComplete: boolean
}
type Interrupted = { status: 'interrupted' | 'denied' | 'invalid_continuation' }

// Only validated original sources belong here. A missing proof withholds its dependent statement.
export type KnowledgeProof = {
  kind: 'state' | 'event' | 'issue' | 'fix' | 'report'
  rule?: boolean
  replacesRule?: boolean
  /** A dated decision or statement. Without a head it stays history and is never current. */
  historical?: boolean
  /** Who recorded it. An agent's decision must never read as the owner's. */
  author?: 'owner' | 'agent'
  lifecycle: 'active' | 'superseded'
  currentHead: boolean
  validNow: boolean
  observedAt: string
  recordedAt: string
  replacement?: { readPath: string; effectiveAt: string; recordedAt: string }
  qualification?: 'disputed' | 'delivery_gap'
  support: readonly string[]
}

export type KnowledgeStateSource = {
  first(question: string, area: string, user: Reader): Promise<Page | Interrupted>
  resume(token: string, request: Request): Promise<Page | Interrupted>
  // Check the actual page binding and source authority even for a terminal empty page.
  verify(request: Request, page: Page, prior: Position | null): Promise<{
    bound: Request
    through: number
    proofs: ReadonlyMap<string, KnowledgeProof>
  } | Interrupted>
}

export function matchesRequest(a: Request, b: Request) {
  return a.user.tenantId === b.user.tenantId && a.user.workspace === b.user.workspace &&
    a.user.userId === b.user.userId && a.question === b.question && a.area === b.area &&
    a.view === b.view && a.runId === b.runId && a.revision === b.revision
}

export function disposition(proof: KnowledgeProof, view: Request['view']) {
  if (proof.lifecycle === 'superseded') {
    if (view !== 'history') return 'outside_view'
    const link = proof.replacement
    return link?.readPath && link.effectiveAt && link.recordedAt ? 'superseded' : 'unverified'
  }
  if (proof.lifecycle !== 'active') return 'unverified'
  if (proof.kind === 'event') return view === 'current' ? 'outside_view' : 'observation'
  if (proof.historical && !proof.currentHead) return view === 'current' ? 'outside_view' : 'historical_record'
  if (!proof.currentHead || !proof.validNow) return 'unverified'
  if (proof.kind === 'report') return 'agent_report'
  if (proof.kind === 'fix') return 'resolution_reported'
  return proof.kind === 'issue' ? 'issue_reported' : 'current'
}

export function supported(proof: KnowledgeProof | undefined): proof is KnowledgeProof {
  return !!proof?.support.length && proof.support.every(Boolean) && !!proof.observedAt && !!proof.recordedAt
}

// A cancelled query cannot consume the position. Keep real programming errors observable.
async function interruptible<T>(work: () => Promise<T>): Promise<T | { status: 'interrupted' }> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || ('code' in error && error.code === '57014')))
      return { status: 'interrupted' }
    throw error
  }
}

// Positions are issued and stored by the server, never reconstructed from model arguments.
// A retry after interruption may use only the last confirmed position.
export async function readKnowledgeState(
  source: KnowledgeStateSource, request: Request, step: { first: true } | { next: Position | null },
) {
  const prior = 'next' in step ? step.next : null
  const stop = (status: Interrupted['status']) => ({
    status, coverage: 'unknown' as const, entries: [], next: status === 'interrupted' ? prior : null,
  })
  if ('next' in step && (!prior?.token || !Number.isSafeInteger(prior.through) || prior.through <= 0 ||
      !matchesRequest(request, prior.request))) return stop('invalid_continuation')
  const page = await interruptible(() => prior ? source.resume(prior.token, request)
    : source.first(request.question, request.area, request.user))
  if ('status' in page) return stop(page.status)
  if (page.revision !== request.revision || (page.next !== null && (!page.next || page.next === prior?.token)))
    return stop('invalid_continuation')

  const paths = [...new Set(page.entries.map(e => e.readPath))]
  if (paths.some(path => !path)) return stop('interrupted')
  const verified = await interruptible(() => source.verify(request, page, prior))
  if ('status' in verified) return stop(verified.status)
  if (!matchesRequest(request, verified.bound)) return stop('denied')
  const { proofs, through } = verified
  const previous = prior?.through ?? 0
  if (!Number.isSafeInteger(through) || through < previous + page.entries.length ||
      (page.next !== null && through === previous)) return stop('invalid_continuation')

  let incomplete = Boolean(prior?.incomplete) || !page.sliceComplete
  const entries = []
  const resolvedIssues = new Set(prior?.resolvedIssues)
  const emitted = new Set<string>()
  for (const path of paths) {
    const original = proofs.get(path)
    if (!supported(original)) {
      incomplete = true
      continue
    }
    const resolve = request.view !== 'history' && original.lifecycle === 'superseded' &&
      (original.kind === 'issue' || original.rule === true)
    const readPath = resolve ? original.replacement?.readPath : path
    const proof = resolve && readPath ? proofs.get(readPath) : original
    if (!readPath || !supported(proof) ||
        (resolve && ((original.kind === 'issue' ? proof.kind !== 'fix' : !['report', 'state'].includes(proof.kind)) ||
          proof.lifecycle !== 'active' || !original.replacement?.effectiveAt ||
          !original.replacement.recordedAt || original.currentHead))) {
      incomplete = true
      continue
    }
    const state = disposition(proof, request.view)
    if (state === 'outside_view') continue
    if (state === 'unverified') {
      incomplete = true
      continue
    }
    const qualification = proof.qualification ?? original.qualification
    if (qualification) incomplete = true
    // A correction may be ranked independently. Consume its provider position once
    // without repeating a redirected result in this page or a later one.
    if (resolvedIssues.has(readPath)) continue
    if (state === 'resolution_reported' || resolve || proof.replacesRule) resolvedIssues.add(readPath)
    if (emitted.has(readPath)) continue
    emitted.add(readPath)
    const support = resolve ? original.support : proof.support
    entries.push({ readPath, state, qualification, author: proof.author, expired: (state === 'historical_record' || state === 'observation') && !proof.validNow,
      observedAt: proof.observedAt, recordedAt: proof.recordedAt, support,
      replacement: state === 'superseded' ? proof.replacement : undefined })
  }
  const next = page.next === null ? null : {
    request: { ...request, user: { ...request.user } }, token: page.next, through,
    delivered: (prior?.delivered ?? 0) + entries.length, incomplete,
    resolvedIssues: [...resolvedIssues],
  }
  return { status: 'read' as const, coverage: incomplete || next ? 'partial' as const : 'complete' as const,
    entries, next, through }
}
