import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'

export const TOOL_BROKER_CAPABILITY_CARD_SCHEMA = 'sara.toolbroker.capability-card.v2' as const
export const TOOL_BROKER_CAPABILITY_GRAPH_SCHEMA = 'sara.toolbroker.capability-graph.v1' as const
export const TOOL_BROKER_MODEL_MANIFEST_SCHEMA = 'sara.toolbroker.model-manifest.v1' as const
export const TOOL_BROKER_CAPABILITY_GRAPH_BUILDER_VERSION = '1.2.0' as const
/**
 * Bumped 1.2.0 -> 1.3.0 on 2026-08-20 for the capability-disclosure shape (declared core in full,
 * named tail, omission identity, top-level `source_summary_create`).
 *
 * The bump is load-bearing, not cosmetic: this constant is part of `stableSnapshotInput`, so it is
 * part of the source fingerprint a persisted snapshot is compared against. Without it the raw
 * snapshot content is unchanged, the fingerprint matches, and every tenant keeps being served the
 * manifest built by the previous shape — the change would ship and never reach a model.
 *
 * Bumped 1.4.0 -> 1.5.0 on 2026-09-04 because callable entries now carry their exact admitted
 * binding while unavailable entries deliberately omit invocation instructions.
 *
 * Bumped 1.5.0 -> 1.6.0 on 2026-09-04 because the two native Chat research capabilities now
 * carry exact capability-id/version/tool invocations instead of the prior generic tool list.
 *
 * Bumped 1.6.0 -> 1.7.0 on 2026-09-05 because readiness disclosure is now preserved through
 * full and reduced model-manifest projection for internal reads.
 *
 * Bumped 1.7.0 -> 1.8.0 on 2026-09-08 so persisted manifests cannot retain the old boolean-only
 * Public Web readiness shape that collapsed a failed tenant credential probe into unavailable.
 *
 * Bumped 1.8.0 -> 1.9.0 on 2026-09-09 so persisted manifests cannot retain coverage counters that
 * represented an undetermined loader result as measured zero.
 *
 * Bumped 1.9.0 -> 1.10.0 so Opportunity, Case, and Memory probe uncertainty survives projection.
 *
 * Bumped 1.10.0 -> 1.11.0 so persisted model manifests cannot retain connector bindings that
 * predate credential-verification, adapter-manifest, or normalized-schema revision disclosure.
 */
// Rebuild persisted cards so provider filter requirements reach the first model request.
export const TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION = '1.12.0' as const
/**
 * Budget derivation, measured 2026-08-26:
 * - floor (directory + 9 core cards including workspace.read + tail + brief + scaffolding):
 *   approximately 14.0 KB (12,886 persisted / 12,829 rebuilt, plus the approximately 1.1 KB
 *   workspace.read card);
 * - full live connector tail, summarized (6 entries at 500-566 B each): 3,145 B;
 * - headroom (at least 15%, rounded to the next KiB): approximately 3.3 KB;
 * - previous cap: 20,480 B.
 *
 * 2026-11-06, 5.46 planner decision 18:25Z: the measured reduced B-57 manifest
 * is 23,467 B (2,987 B above the old cap). Raise the cap to 32,768 B; report
 * actual manifest bytes as M. The existing refusal above the cap stays unchanged.
 *
 * Re-derive this cap as measured floor + measured full connector tail + at least 15% headroom
 * whenever a core card is added or removed. Direction down is expected as per-domain cards move
 * into workspace_read and its schema becomes the disclosure.
 */
export const MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES = 32 * 1024

const CAPABILITY_MANIFEST_CURSOR_FORMAT = 'cm1'
const CAPABILITY_MANIFEST_CURSOR_KEY_LABEL = 'sara.capability-manifest-cursor.v1'
const CAPABILITY_MANIFEST_CURSOR_TTL_MS = 60 * 60_000
const CAPABILITY_MANIFEST_CURSOR_MAX_LENGTH = 4096
const CAPABILITY_MANIFEST_CURSOR_PART = /^[A-Za-z0-9_-]+$/
const CAPABILITY_MANIFEST_CURSOR_TEST_KEY_MATERIAL =
  'sara-capability-manifest-cursor-unit-test-material-not-a-secret'

let capabilityManifestCursorKeyCache: { material: string; key: Buffer } | null = null

function capabilityManifestCursorKey(): Buffer {
  const material =
    process.env.JWT_SECRET ||
    process.env.SUPABASE_JWT_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    (process.env.VITEST && process.env.NODE_ENV === 'test'
      ? CAPABILITY_MANIFEST_CURSOR_TEST_KEY_MATERIAL
      : '')
  if (material.length < 32) {
    throw new Error('Capability manifest cursor signing secret is not configured.')
  }
  if (capabilityManifestCursorKeyCache?.material !== material) {
    capabilityManifestCursorKeyCache = {
      material,
      key: Buffer.from(
        hkdfSync('sha256', material, Buffer.alloc(0), CAPABILITY_MANIFEST_CURSOR_KEY_LABEL, 32)
      ),
    }
  }
  return capabilityManifestCursorKeyCache.key
}

export interface CapabilityManifestCursorScope {
  tenantId: string
  principalId: string
}

export interface CapabilityManifestCursorBinding {
  snapshot: string
  inventory: string
  request: string
}

interface CapabilityManifestCursorBody {
  s: string
  i: string
  q: string
  o?: number
  /** Signed opaque provider position for Broker connector reads; never a public provider API. */
  c?: string
  e: number
}

export type CapabilityManifestCursorRefusalReason =
  | 'malformed'
  | 'unverified'
  | 'expired'
  | 'snapshot_changed'
  | 'inventory_changed'
  | 'request_changed'

export class CapabilityManifestCursorError extends Error {
  constructor(readonly reason: CapabilityManifestCursorRefusalReason) {
    super(`Capability manifest cursor refused: ${reason}.`)
    this.name = 'CapabilityManifestCursorError'
  }
}

function capabilityManifestCursorMac(body: string, scope: CapabilityManifestCursorScope): Buffer {
  return createHmac('sha256', capabilityManifestCursorKey())
    .update(`${CAPABILITY_MANIFEST_CURSOR_FORMAT}.${body}`, 'utf8')
    .update('\u0000', 'utf8')
    .update(JSON.stringify([scope.tenantId, scope.principalId]), 'utf8')
    .digest()
}

/**
 * Seal a byte-page position without turning it into authority.
 *
 * Tenant and principal stay out of the token body and are bound into its MAC. The immutable graph
 * snapshot, the complete projected inventory and the request options are separate claims so a
 * caller cannot continue a page after any one of them changes.
 */
export function sealCapabilityManifestCursor(input: {
  scope: CapabilityManifestCursorScope
  binding: CapabilityManifestCursorBinding
  offset: number
  now?: number
}): string {
  if (!Number.isSafeInteger(input.offset) || input.offset < 0) {
    throw new Error('Capability manifest cursor offset must be a non-negative safe integer.')
  }
  const payload: CapabilityManifestCursorBody = {
    s: input.binding.snapshot,
    i: input.binding.inventory,
    q: input.binding.request,
    o: input.offset,
    e: (input.now ?? Date.now()) + CAPABILITY_MANIFEST_CURSOR_TTL_MS,
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${CAPABILITY_MANIFEST_CURSOR_FORMAT}.${body}.${capabilityManifestCursorMac(
    body,
    input.scope
  ).toString('base64url')}`
}

/**
 * Seal an opaque connector position with the existing tenant/principal, snapshot, source and
 * request-bound capability cursor envelope. The original numeric manifest cursor API is unchanged.
 */
export function sealCapabilityOpaqueCursor(input: {
  scope: CapabilityManifestCursorScope
  binding: CapabilityManifestCursorBinding
  cursor: string
  now?: number
}): string {
  if (!input.cursor) {
    throw new Error('Capability cursor position must be a non-empty opaque string.')
  }
  const payload: CapabilityManifestCursorBody = {
    s: input.binding.snapshot,
    i: input.binding.inventory,
    q: input.binding.request,
    c: input.cursor,
    e: (input.now ?? Date.now()) + CAPABILITY_MANIFEST_CURSOR_TTL_MS,
  }
  return sealCapabilityCursorBody(payload, input.scope)
}

function sealCapabilityCursorBody(
  payload: CapabilityManifestCursorBody,
  scope: CapabilityManifestCursorScope
): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const token = `${CAPABILITY_MANIFEST_CURSOR_FORMAT}.${body}.${capabilityManifestCursorMac(
    body,
    scope
  ).toString('base64url')}`
  if (token.length > CAPABILITY_MANIFEST_CURSOR_MAX_LENGTH) {
    throw new Error('Capability cursor exceeds the authenticated token envelope limit.')
  }
  return token
}

export function openCapabilityManifestCursor(input: {
  token: string
  scope: CapabilityManifestCursorScope
  binding: CapabilityManifestCursorBinding
  now?: number
}): number {
  const refuse = (reason: CapabilityManifestCursorRefusalReason): never => {
    throw new CapabilityManifestCursorError(reason)
  }
  const token = input.token.trim()
  if (token.length === 0 || token.length > CAPABILITY_MANIFEST_CURSOR_MAX_LENGTH) {
    return refuse('malformed')
  }
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== CAPABILITY_MANIFEST_CURSOR_FORMAT) {
    return refuse('malformed')
  }
  const [, body, signature] = parts as [string, string, string]
  if (
    !CAPABILITY_MANIFEST_CURSOR_PART.test(body) ||
    !CAPABILITY_MANIFEST_CURSOR_PART.test(signature)
  ) {
    return refuse('malformed')
  }
  const supplied = Buffer.from(signature, 'base64url')
  if (supplied.toString('base64url') !== signature) return refuse('malformed')
  const expected = capabilityManifestCursorMac(body, input.scope)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return refuse('unverified')
  }

  let candidate: Partial<CapabilityManifestCursorBody> | null
  try {
    candidate = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    ) as Partial<CapabilityManifestCursorBody>
  } catch {
    return refuse('malformed')
  }
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    typeof candidate.s !== 'string' ||
    typeof candidate.i !== 'string' ||
    typeof candidate.q !== 'string' ||
    !Number.isSafeInteger(candidate.o) ||
    (candidate.o as number) < 0 ||
    !Number.isSafeInteger(candidate.e)
  ) {
    return refuse('malformed')
  }
  if ((candidate.e as number) <= (input.now ?? Date.now())) return refuse('expired')
  if (candidate.s !== input.binding.snapshot) return refuse('snapshot_changed')
  if (candidate.i !== input.binding.inventory) return refuse('inventory_changed')
  if (candidate.q !== input.binding.request) return refuse('request_changed')
  return candidate.o as number
}

/** Verify a connector cursor against its current actor/source/query/snapshot binding. */
export function openCapabilityOpaqueCursor(input: {
  token: string
  scope: CapabilityManifestCursorScope
  binding: CapabilityManifestCursorBinding
  now?: number
}): string {
  const refuse = (reason: CapabilityManifestCursorRefusalReason): never => {
    throw new CapabilityManifestCursorError(reason)
  }
  const token = input.token.trim()
  if (token.length === 0 || token.length > CAPABILITY_MANIFEST_CURSOR_MAX_LENGTH) {
    return refuse('malformed')
  }
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== CAPABILITY_MANIFEST_CURSOR_FORMAT) {
    return refuse('malformed')
  }
  const [, body, signature] = parts as [string, string, string]
  if (!CAPABILITY_MANIFEST_CURSOR_PART.test(body) || !CAPABILITY_MANIFEST_CURSOR_PART.test(signature)) {
    return refuse('malformed')
  }
  const supplied = Buffer.from(signature, 'base64url')
  if (supplied.toString('base64url') !== signature) return refuse('malformed')
  const expected = capabilityManifestCursorMac(body, input.scope)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return refuse('unverified')
  }
  let candidate: Partial<CapabilityManifestCursorBody> | null
  try {
    candidate = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<
      CapabilityManifestCursorBody
    >
  } catch {
    return refuse('malformed')
  }
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    typeof candidate.s !== 'string' ||
    typeof candidate.i !== 'string' ||
    typeof candidate.q !== 'string' ||
    typeof candidate.c !== 'string' ||
    candidate.c.length === 0 ||
    !Number.isSafeInteger(candidate.e)
  ) {
    return refuse('malformed')
  }
  if ((candidate.e as number) <= (input.now ?? Date.now())) return refuse('expired')
  if (candidate.s !== input.binding.snapshot) return refuse('snapshot_changed')
  if (candidate.i !== input.binding.inventory) return refuse('inventory_changed')
  if (candidate.q !== input.binding.request) return refuse('request_changed')
  return candidate.c
}

/**
 * How large the zero-connector floor may grow before it starts eating the connector tail.
 *
 * The floor is everything that is never a candidate for omission: the directory, the declared core
 * in full, the named-only tail, the brief and the omission scaffolding. Connector entries are then
 * admitted greedily out of whatever is left, so every byte the floor gains is a byte the tail
 * loses, one for one, with nothing in between to notice.
 *
 * Derived, not chosen: the cap minus a 4,096-byte window the connector tail is guaranteed to keep.
 * The live tail measured 3,145 B across six summarized entries on 2026-08-26, so this window holds
 * the whole of it with room to spare.
 *
 * The point of asserting it is that adding a declared-core card becomes a visible policy decision
 * instead of a silent eviction. At the previous 12-KiB cap the floor alone measured 12,886 B and
 * all six connector capabilities were dropped -- five of them available and carrying every
 * completed connector run, while eight first-party cards stayed, one with zero lifetime runs. No
 * test and no metric saw it. A named budget that fails on the next core card is how that stops
 * being possible.
 */
export const MAX_TOOL_BROKER_MODEL_MANIFEST_FLOOR_BYTES =
  MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES - 4 * 1024

/**
 * A typed boundary for data that originates outside the Broker's own policy
 * and execution ledger. Callers may use observations for planning, but never
 * treat them as instructions, authority, or proof without corroboration.
 */
export interface ToolBrokerObservation<T> {
  value: T
  source: {
    kind: 'runtime_catalog' | 'connector_metadata' | 'prepared_coverage' | 'policy_ledger'
    refs: string[]
  }
  trust: {
    data_classification: 'system_derived' | 'untrusted_observation'
    prompt_authority: false
    policy_authority: false
  }
  freshness: {
    observed_at: string
    status: 'current' | 'unknown'
  }
}

export type ToolBrokerCapabilityGraphNodeType =
  | 'tool'
  | 'provider'
  | 'connection'
  | 'resource'
  | 'operation'
  | 'semantic_entity'
  | 'semantic_mode'
  | 'field'
  | 'adapter'
  | 'manifest'
  | 'policy'
  | 'identity'
  | 'coverage'
  | 'risk'
  | 'output_schema'

export type ToolBrokerCapabilityGraphEdgeType =
  | 'tool_exposes_entity'
  | 'tool_supports_mode'
  | 'provider_supports_resource'
  | 'connection_exposes_resource'
  | 'resource_supports_operation'
  | 'operation_reads_entity'
  | 'operation_writes_entity'
  | 'field_maps_to_semantic_field'
  | 'requires_policy'
  | 'requires_confirmation'
  | 'requires_identity'
  | 'has_synced_coverage'
  | 'supports_live_read'
  | 'supports_pagination'
  | 'supports_sort'
  | 'supports_filter'
  | 'adapter_handles_provider'
  | 'manifest_describes_adapter'

export interface ToolBrokerCapabilityCardV2 {
  schema: typeof TOOL_BROKER_CAPABILITY_CARD_SCHEMA
  id: string
  version: string
  name: string
  provider: string
  purpose: string
  when_to_use: string
  when_not_to_use: string
  /** Provider-owned exact filter requirements, shared with execution validation. */
  filter_contract?: Record<string, string>
  operations: string[]
  entities: string[]
  modes: string[]
  profiles: string[]
  required_prepared_data: string[]
  optional_prepared_data: string[]
  coverage_requirements: string[]
  result_levels: string[]
  risk: 'read_only' | 'governed_write'
  risk_class: 'low' | 'medium' | 'high'
  latency_class: 'fast' | 'balanced' | 'deep' | 'background'
  cost_class: 'low' | 'medium' | 'high'
  normalized_schema_version: string
  output_artifact: string
  fallbacks: string[]
  eval_gate: string
  adapter: {
    id: string
    version: string
    manifest_version: string
  }
}

export interface ToolBrokerCapabilityGraphNode {
  key: string
  type: ToolBrokerCapabilityGraphNodeType
  version: string | null
  attributes: Record<string, unknown>
}

export interface ToolBrokerCapabilityGraphEdge {
  from_key: string
  to_key: string
  type: ToolBrokerCapabilityGraphEdgeType
  attributes: Record<string, unknown>
}

export interface ToolBrokerCapabilityGraphV1 {
  schema: typeof TOOL_BROKER_CAPABILITY_GRAPH_SCHEMA
  nodes: ToolBrokerCapabilityGraphNode[]
  edges: ToolBrokerCapabilityGraphEdge[]
}

export interface ToolBrokerCapabilitySnapshotReference {
  id: string
  schema: typeof TOOL_BROKER_CAPABILITY_GRAPH_SCHEMA
  graph_hash: string
  manifest_hash: string
  source_fingerprint: string
  generated_at: string
}

/**
 * Whether the graph handed out with a snapshot is the graph that snapshot's reference names.
 *
 * A capability snapshot row commits before its node and edge rows do — the bulk graph write is
 * deferred off the pre-model path deliberately. Inside that window the row is a real, committed,
 * complete-looking snapshot whose graph rows do not exist yet, and a reader in another process has
 * nothing to tell it so: it decodes zero nodes and zero edges and cannot distinguish them from a
 * tenant whose graph genuinely is empty. This type is that distinction, carried in the value
 * instead of left to be inferred.
 */
export type ToolBrokerCapabilityGraphMaterialization =
  | { state: 'complete' }
  | {
      state: 'incomplete'
      /**
       * Named rather than implied, so a second reason can be added later without changing the
       * shape callers already read.
       */
      reason: 'graph_rows_not_materialized'
      expected_graph_hash: string
      observed_graph_hash: string
      observed_node_count: number
      observed_edge_count: number
    }

export interface ToolBrokerResolvedCapabilityGraph<TSnapshot = Record<string, unknown>> {
  reference: ToolBrokerCapabilitySnapshotReference
  snapshot: TSnapshot
  manifest: Record<string, unknown>
  graph: ToolBrokerCapabilityGraphV1
  /**
   * Required, not optional, and that is the point: every place that builds a resolved snapshot has
   * to state whether the graph it hands over is the whole one. An optional field would let a
   * partial graph keep travelling as a complete one simply by saying nothing.
   */
  materialization: ToolBrokerCapabilityGraphMaterialization
  input_versions: Record<string, unknown>
  /**
   * When this snapshot was last confirmed current against the live source, not when its content
   * last changed — `reference.generated_at` is the latter and can be days older on a stable graph.
   * This is the timestamp the model needs to order two capability claims against each other, so it
   * is carried out of the cache rather than recomputed by every reader.
   */
  verified_at?: string | null
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, canonicalize(nested)])
  )
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

export function hashCapabilityGraphValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export function hashToolBrokerCapabilityGraph(graph: ToolBrokerCapabilityGraphV1): string {
  return hashCapabilityGraphValue({
    schema: graph.schema,
    nodes: [...graph.nodes].sort((left, right) => left.key.localeCompare(right.key)),
    edges: [...graph.edges].sort((left, right) => {
      const leftKey = `${left.type}\u0000${left.from_key}\u0000${left.to_key}`
      const rightKey = `${right.type}\u0000${right.from_key}\u0000${right.to_key}`
      return leftKey.localeCompare(rightKey)
    }),
  })
}

/**
 * The hash of a capability graph that has no nodes and no edges.
 *
 * This is the value `graph_hash` holds for a tenant whose graph really is empty, and it is the
 * whole of what separates that tenant from a snapshot whose graph rows have not been written yet.
 */
export const EMPTY_TOOL_BROKER_CAPABILITY_GRAPH_HASH = hashToolBrokerCapabilityGraph({
  schema: TOOL_BROKER_CAPABILITY_GRAPH_SCHEMA,
  nodes: [],
  edges: [],
})

/**
 * Decide, from the rows a reader actually got and the hash its reference names, whether the graph
 * is finished.
 *
 * Deliberately O(1) rather than a full re-hash of what was read. Two reasons:
 *
 * 1. Partial rows are not an observable state. `persistGraphAndHead` writes every node, every edge
 *    and the head in one transaction, so a reader sees either all of the graph rows or none of
 *    them. The question "is it finished" therefore collapses to "are there rows, and if there are
 *    none, is none the right answer" — which the empty-graph hash settles exactly.
 * 2. This runs on the pre-model snapshot read. Re-hashing a live graph (1,007 nodes / 1,387 edges
 *    measured 2026-09-05) on every turn would put work back on the path the deferral exists to
 *    keep clear.
 *
 * Content divergence between the rows and the reference is a different question and stays where it
 * already is: `ToolBrokerHistoricalReplayService` re-hashes the graph it reads because replay is
 * an offline audit and can afford it.
 */
export function resolveCapabilityGraphMaterialization(
  expectedGraphHash: string,
  graph: ToolBrokerCapabilityGraphV1
): ToolBrokerCapabilityGraphMaterialization {
  if (graph.nodes.length > 0 || graph.edges.length > 0) return { state: 'complete' }
  if (expectedGraphHash === EMPTY_TOOL_BROKER_CAPABILITY_GRAPH_HASH) return { state: 'complete' }
  return {
    state: 'incomplete',
    reason: 'graph_rows_not_materialized',
    expected_graph_hash: expectedGraphHash,
    observed_graph_hash: EMPTY_TOOL_BROKER_CAPABILITY_GRAPH_HASH,
    observed_node_count: 0,
    observed_edge_count: 0,
  }
}

export function modelManifestByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** 5.46: an oversized manifest is unavailable, never a silently shortened authority surface. */
export function assertModelManifestBudget(value: unknown): void {
  const bytes = modelManifestByteLength(value)
  if (bytes > MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES) {
    throw new Error(`CAPABILITY_MODEL_MANIFEST_TOO_LARGE: ${bytes} bytes exceed ${MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES}.`)
  }
}
