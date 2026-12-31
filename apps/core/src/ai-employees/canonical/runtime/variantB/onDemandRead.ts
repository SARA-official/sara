import { createHash } from 'node:crypto'

/**
 * Variant B on-demand tool read contract.
 *
 * Reads run against a frozen snapshot with an explicit state. A snapshot either serves the
 * complete admitted population through total/order/cursor/provenance, or it returns an explicit
 * preparing/stale/evicted/outage/error state. An empty page never establishes absence, and an
 * unavailable semantic embedding never silently falls back to lexical ranking.
 *
 * The existing canonical security barriers stay code barriers: tenant, S83, NoAI, visibility,
 * source state, deleted, trash and role are applied before anything reaches a record.
 */
export type VariantBReadStatus = 'preparing' | 'ready' | 'stale' | 'evicted' | 'outage' | 'error'

export type VariantBWithholdReason = 'tenant' | 's83' | 'noai' | 'visibility' | 'source' | 'deleted' | 'trash' | 'role'

export interface VariantBReadPrincipal {
  tenantId: string
  userId: string
  roles?: readonly string[]
  owner?: boolean
}

export interface VariantBReadProvenance {
  sourceType: string
  sourceRef: string
  observedAt: string
  revision?: string
}

export interface VariantBSnapshotObject {
  ref: string
  store: string
  tenantId: string
  visibilityScope?: string | null
  permittedRoles?: readonly string[] | null
  ownerUserId?: string | null
  noAiUsage?: boolean | null
  s83Hidden?: boolean | null
  deletedAt?: string | null
  trashState?: string | null
  sourceState?: string | null
  revision?: string | null
  title?: string | null
  body?: string | null
  provenance?: Partial<VariantBReadProvenance> | null
}

export interface VariantBSnapshotError {
  code?: string
  message?: string
  visible?: boolean
}

export interface VariantBSnapshotAdmission {
  reader: 'canonical_chat_memory_read'
  readerInput: {
    tenantId: string
    userId: string
    threadId: string
    turnId: string
    sessionId?: string | null
  }
  /** Canonical barriers the reader enforced before the snapshot was built. */
  barriers: readonly string[]
  revision: string
}

export interface VariantBSnapshot {
  state: VariantBReadStatus
  revision?: string | null
  digest?: string | null
  objects?: readonly VariantBSnapshotObject[] | null
  admission?: VariantBSnapshotAdmission | null
  embedding?: { status?: string | null; error?: VariantBSnapshotError | null } | null
  error?: VariantBSnapshotError | null
  retry?: { afterMs?: number | null; cursor?: string | null } | null
  observedAt?: string | null
}

export interface VariantBOnDemandRequest {
  kind?: string
  question?: string
  limit?: number
  cursor?: string
  mode?: string
  expectedRevision?: string
}

export interface VariantBReadRecord {
  ref: string
  store: string
  title: string
  body: string
  revision: string
  provenance: VariantBReadProvenance
}

export interface VariantBReadPage {
  total: number
  order: string
  cursor: string | null
  hasMore: boolean
  complete: boolean
}

export interface VariantBReadCoverage {
  examined: number
  admitted: number
  withheld: number
  byReason: Record<string, number>
  complete: boolean
  absenceClaimAllowed: boolean
}

export interface VariantBReadError {
  code: string
  message: string
  visible: true
}

export interface VariantBOnDemandResult {
  status: VariantBReadStatus
  records: VariantBReadRecord[]
  page: VariantBReadPage
  coverage: VariantBReadCoverage
  absenceWarning?: string
  retry?: { afterMs: number; cursor?: string }
  error?: VariantBReadError
  epoch?: { revision: string; digest?: string }
}

export interface VariantBOnDemandInput {
  principal: VariantBReadPrincipal
  request: VariantBOnDemandRequest
  snapshot: VariantBSnapshot
}

const WITHHOLD_REASONS: readonly VariantBWithholdReason[] = [
  'tenant', 's83', 'noai', 'visibility', 'source', 'deleted', 'trash', 'role',
]

const ORDER = 'variant-b-snapshot-order.v1'
const EMPTY_ABSENCE_WARNING =
  'An empty display does not establish absence. Run the complete cursor walk and check explicit coverage before making an absence claim. Eine leere Anzeige begruendet keine Abwesenheit.'

function emptyPage(order = ORDER): VariantBReadPage {
  return { total: 0, order, cursor: null, hasMore: false, complete: false }
}

function emptyCoverage(absenceClaimAllowed = false): VariantBReadCoverage {
  return {
    examined: 0,
    admitted: 0,
    withheld: 0,
    byReason: Object.fromEntries(WITHHOLD_REASONS.map(reason => [reason, 0])),
    complete: false,
    absenceClaimAllowed,
  }
}

function visibleError(code: string, message: string): VariantBReadError {
  return { code, message, visible: true }
}

function normalizeRetry(retry: VariantBSnapshot['retry']): { afterMs: number; cursor?: string } | undefined {
  if (!retry) return undefined
  const afterMs = typeof retry.afterMs === 'number' && Number.isFinite(retry.afterMs) && retry.afterMs > 0
    ? retry.afterMs : 250
  return { afterMs, ...(typeof retry.cursor === 'string' && retry.cursor ? { cursor: retry.cursor } : {}) }
}

function notReadyResult(snapshot: VariantBSnapshot): VariantBOnDemandResult | null {
  if (snapshot.state === 'ready') return null
  const status = snapshot.state as Exclude<VariantBReadStatus, 'ready'>
  const defaults: Record<Exclude<VariantBReadStatus, 'ready'>, VariantBReadError> = {
    preparing: visibleError('VARIANT_B_PREPARING', 'The prepared snapshot is still being built; retry when it is ready.'),
    stale: visibleError('VARIANT_B_STALE', 'The snapshot source revision advanced; reread from a current revision.'),
    evicted: visibleError('VARIANT_B_EVICTED', 'The prepared snapshot was evicted; prepare or read it again.'),
    outage: visibleError('VARIANT_B_OUTAGE', 'The prepared read store is unavailable; this is not an empty result.'),
    error: visibleError('VARIANT_B_ERROR', 'The on-demand read failed; this is not an empty result.'),
  }
  const supplied = snapshot.error
  const error = status === 'preparing' && !supplied ? undefined : visibleError(
    supplied?.code ?? defaults[status].code,
    supplied?.message ?? defaults[status].message,
  )
  const retry = normalizeRetry(snapshot.retry)
  return {
    status,
    records: [],
    page: emptyPage(),
    coverage: emptyCoverage(false),
    ...(retry ? { retry } : status === 'preparing' ? { retry: { afterMs: 250 } } : {}),
    ...(error ? { error } : {}),
    ...(snapshot.revision ? { epoch: { revision: snapshot.revision, ...(snapshot.digest ? { digest: snapshot.digest } : {}) } } : {}),
    absenceWarning: EMPTY_ABSENCE_WARNING,
  }
}

const REQUIRED_CANONICAL_BARRIERS = ['rls_tenant', 's83', 'noai', 'visibility', 'source', 'deleted', 'trash', 'role'] as const

function hasExplicitSecurityMetadata(object: VariantBSnapshotObject): boolean {
  return typeof object.tenantId === 'string' && (
    object.visibilityScope !== undefined || object.permittedRoles !== undefined || object.ownerUserId !== undefined ||
    object.noAiUsage !== undefined || object.s83Hidden !== undefined || object.deletedAt !== undefined ||
    object.trashState !== undefined || object.sourceState !== undefined
  )
}

function canonicalAdmissionMatches(
  principal: VariantBReadPrincipal,
  snapshot: VariantBSnapshot,
  object: VariantBSnapshotObject,
): boolean {
  const admission = snapshot.admission
  if (!admission || admission.reader !== 'canonical_chat_memory_read') return false
  if (!Array.isArray(admission.barriers) ||
      !REQUIRED_CANONICAL_BARRIERS.every(barrier => admission.barriers.includes(barrier))) return false
  if (admission.revision !== (snapshot.revision ?? '')) return false
  if (admission.readerInput.tenantId !== principal.tenantId) return false
  if (admission.readerInput.userId !== principal.userId) return false
  if (object.tenantId !== principal.tenantId) return false
  return true
}

function withheldReason(
  principal: VariantBReadPrincipal,
  object: VariantBSnapshotObject,
  canonicalAdmitted: boolean,
): VariantBWithholdReason | null {
  if (object.tenantId !== principal.tenantId) return 'tenant'
  if (object.s83Hidden === true) return 's83'
  if (object.noAiUsage === true) return 'noai'
  if (object.deletedAt != null && object.deletedAt !== '') return 'deleted'
  if (object.trashState != null && object.trashState !== 'none' && object.trashState !== '') return 'trash'
  if (object.sourceState != null && object.sourceState !== '' && object.sourceState !== 'active') return 'source'
  if (Array.isArray(object.permittedRoles)) {
    const roles = principal.roles ?? []
    if (!object.permittedRoles.some(role => roles.includes(role))) return 'role'
  }
  // Absent flags are not proof of safety. Only an explicit canonical admission proof, or
  // explicit security metadata from the fixture/caller, may admit an object.
  if (!canonicalAdmitted && !hasExplicitSecurityMetadata(object)) return 'visibility'
  const scope = object.visibilityScope
  if (scope && scope !== 'tenant' && scope !== 'public' && scope !== 'workspace') {
    const ownPrivate = scope === 'private' && object.ownerUserId === principal.userId
    if (!ownPrivate && principal.owner !== true) return 'visibility'
  } else if (scope === 'private' && object.ownerUserId !== principal.userId && principal.owner !== true) {
    return 'visibility'
  }
  return null
}

function storeMatchesKind(store: string, kind: string | undefined): boolean {
  if (!kind || kind === 'all') return true
  const normalized = kind.toLowerCase()
  const aliases: Record<string, string> = {
    rule: 'rule', rules: 'rule',
    agreement: 'agreement', agreements: 'agreement',
    knowledge: 'knowledge', facts: 'knowledge',
    development: 'development', dev: 'development',
  }
  return (aliases[normalized] ?? normalized) === store
}

function orderHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 32)
}

interface CursorPayload {
  v: 1
  r: string
  d: string
  o: string
  p: number
  k: string
  t: string
  u: string
}

function encodeCursor(payload: CursorPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${body}.${orderHash(payload)}`
}

function decodeCursor(cursor: string): CursorPayload | null {
  const [body, checksum] = cursor.split('.')
  if (!body || !checksum) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CursorPayload
    if (!payload || payload.v !== 1 || typeof payload.r !== 'string' || typeof payload.p !== 'number' ||
        typeof payload.o !== 'string' || typeof payload.k !== 'string' || typeof payload.t !== 'string' ||
        typeof payload.u !== 'string' || !Number.isInteger(payload.p) || payload.p < 0) return null
    if (orderHash(payload) !== checksum) return null
    return payload
  } catch {
    return null
  }
}

function revisionError(message: string, snapshot: VariantBSnapshot): VariantBOnDemandResult {
  return {
    status: 'stale',
    records: [],
    page: emptyPage(),
    coverage: emptyCoverage(false),
    error: visibleError('VARIANT_B_REVISION_STALE', message),
    ...(snapshot.revision ? { epoch: { revision: snapshot.revision, ...(snapshot.digest ? { digest: snapshot.digest } : {}) } } : {}),
    absenceWarning: EMPTY_ABSENCE_WARNING,
  }
}

/**
 * Executes one explicit on-demand read page. It is synchronous over a frozen snapshot and never
 * calls a store or provider; the caller supplies the snapshot and its state.
 */
export function executeVariantBOnDemandRead(input: VariantBOnDemandInput): VariantBOnDemandResult {
  const { principal, request, snapshot } = input
  const notReady = notReadyResult(snapshot)
  if (notReady) return notReady

  const revision = snapshot.revision ?? ''
  const digest = snapshot.digest ?? ''
  if (typeof request.expectedRevision === 'string' && request.expectedRevision !== revision) {
    return revisionError(
      `Snapshot revision ${revision || '(none)'} does not match expected revision ${request.expectedRevision}; the read is stale.`,
      snapshot,
    )
  }

  const mode = (request.mode ?? 'all').toLowerCase()
  if (mode === 'semantic') {
    const embeddingStatus = (snapshot.embedding?.status ?? '').toLowerCase()
    const available = ['ready', 'ok', 'available'].includes(embeddingStatus)
    if (!available) {
      const supplied = snapshot.embedding?.error
      return {
        status: 'outage',
        records: [],
        page: emptyPage(),
        coverage: emptyCoverage(false),
        error: visibleError(
          'VARIANT_B_EMBEDDING_UNAVAILABLE',
          `Semantic embedding unavailable: ${supplied?.message ?? 'no silent lexical fallback is allowed'}.`,
        ),
        ...(revision ? { epoch: { revision, ...(digest ? { digest } : {}) } } : {}),
        absenceWarning: EMPTY_ABSENCE_WARNING,
      }
    }
  }

  const kind = request.kind ?? 'all'
  const normalizedKind = kind.toLowerCase()
  if (normalizedKind !== 'all' &&
      !['rule', 'rules', 'agreement', 'agreements', 'knowledge', 'facts', 'development', 'dev'].includes(normalizedKind)) {
    return {
      status: 'error',
      records: [],
      page: emptyPage(),
      coverage: emptyCoverage(false),
      error: visibleError('VARIANT_B_UNKNOWN_KIND', `Unknown on-demand read kind ${kind}; this is not an empty result.`),
      absenceWarning: EMPTY_ABSENCE_WARNING,
    }
  }

  let offset = 0
  if (request.cursor !== undefined) {
    const cursor = decodeCursor(request.cursor)
    if (!cursor) {
      return {
        status: 'error',
        records: [],
        page: emptyPage(),
        coverage: emptyCoverage(false),
        error: visibleError('VARIANT_B_CURSOR_INVALID', 'The continuation cursor is invalid or was issued for another read; this is not an empty result.'),
        absenceWarning: EMPTY_ABSENCE_WARNING,
      }
    }
    if (cursor.r !== revision || cursor.d !== digest) {
      return revisionError(
        'Cursor revision differs from the current snapshot revision; the read is stale and the cursor must not be reused.',
        snapshot,
      )
    }
    if (cursor.o !== ORDER || cursor.k !== normalizedKind || cursor.t !== principal.tenantId || cursor.u !== principal.userId) {
      return {
        status: 'error',
        records: [],
        page: emptyPage(),
        coverage: emptyCoverage(false),
        error: visibleError('VARIANT_B_CURSOR_BINDING_MISMATCH', 'The continuation cursor does not belong to this principal, order or selection; this is not an empty result.'),
        absenceWarning: EMPTY_ABSENCE_WARNING,
      }
    }
    offset = cursor.p
  }

  const objects = (snapshot.objects ?? []).filter(object => storeMatchesKind(object.store, normalizedKind))
  const byReason: Record<string, number> = Object.fromEntries(WITHHOLD_REASONS.map(reason => [reason, 0]))
  const admitted: VariantBSnapshotObject[] = []
  let examined = 0
  let withheld = 0
  for (const object of objects) {
    examined += 1
    const reason = withheldReason(principal, object, canonicalAdmissionMatches(principal, snapshot, object))
    if (reason) {
      withheld += 1
      byReason[reason] = (byReason[reason] ?? 0) + 1
      continue
    }
    admitted.push(object)
  }

  const total = admitted.length
  if (offset > total) {
    return {
      status: 'error',
      records: [],
      page: emptyPage(),
      coverage: {
        examined,
        admitted: total,
        withheld,
        byReason,
        complete: true,
        absenceClaimAllowed: false,
      },
      error: visibleError('VARIANT_B_CURSOR_OUT_OF_RANGE', 'The continuation cursor points past the admitted population; restart the read without a cursor.'),
      absenceWarning: EMPTY_ABSENCE_WARNING,
    }
  }

  const requestedLimit = request.limit
  const limit = requestedLimit === undefined
    ? total
    : Number.isInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : null
  if (limit === null) {
    return {
      status: 'error',
      records: [],
      page: emptyPage(),
      coverage: emptyCoverage(false),
      error: visibleError('VARIANT_B_INVALID_LIMIT', 'The requested page limit must be a positive integer; no silent default was applied.'),
      absenceWarning: EMPTY_ABSENCE_WARNING,
    }
  }

  const pageObjects = admitted.slice(offset, offset + limit)
  const nextOffset = offset + pageObjects.length
  const hasMore = nextOffset < total
  const observedAt = snapshot.observedAt ?? '1970-01-01T00:00:00.000Z'
  const records: VariantBReadRecord[] = pageObjects.map(object => ({
    ref: object.ref,
    store: object.store,
    title: object.title ?? '',
    body: object.body ?? '',
    revision: object.revision ?? revision,
    provenance: {
      sourceType: object.provenance?.sourceType ?? object.store,
      sourceRef: object.provenance?.sourceRef ?? object.ref,
      observedAt: object.provenance?.observedAt ?? observedAt,
      ...(object.provenance?.revision ? { revision: object.provenance.revision } : {}),
    },
  }))
  const cursor = hasMore ? encodeCursor({
    v: 1, r: revision, d: digest, o: ORDER, p: nextOffset, k: normalizedKind,
    t: principal.tenantId, u: principal.userId,
  }) : null
  return {
    status: 'ready',
    records,
    page: { total, order: ORDER, cursor, hasMore, complete: !hasMore },
    coverage: {
      examined,
      admitted: total,
      withheld,
      byReason,
      complete: true,
      absenceClaimAllowed: false,
    },
    ...(records.length === 0 ? { absenceWarning: EMPTY_ABSENCE_WARNING } : {}),
    ...(revision ? { epoch: { revision, ...(digest ? { digest } : {}) } } : {}),
  }
}
