/**
 * Compares an outgoing provider query against the parameters the provider's own discovered
 * OpenAPI operation declares.
 *
 * Why this exists: `UniversalConnectorService` appends every key of `query_params` blind, and the
 * providers connected here silently ignore keys they do not know. Measured 2026-08-31 on the live
 * ledger: five semantic adapters sent a free-text query parameter that no discovered operation
 * declares, the providers dropped it, and the runs still reported a full unfiltered page as the
 * answer to a search. A dropped parameter has to become a warning the model can read, not a
 * silence.
 *
 * Two states are deliberately distinguished:
 *   - a declared surface with an undeclared key  → the key is a lie; drop it and say so;
 *   - no discovered parameter metadata at all    → nothing is provable; send the key, but forbid
 *     the negative claim. A thin discovery must never take a working read offline.
 */

export interface DeclaredParameterOperation {
  method: string
  path: string
  operation_id?: string | null
  summary?: string | null
  schema_json?: Record<string, unknown> | null
}

export interface DeclaredQueryAudit {
  /** Keys the operation declares no parameter for, sorted. Empty when the surface is unknown. */
  undeclared: string[]
  /** True when the discovery carries no usable query-parameter list for this operation. */
  unknown_surface: boolean
}

function normalizePath(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, '')
  return (trimmed || '/').toLowerCase()
}

/** `/notes/{id}` matches `/notes/306`; a template segment matches exactly one path segment. */
function pathTemplateMatches(templatePath: string, requestPath: string): boolean {
  const template = normalizePath(templatePath)
  const request = normalizePath(requestPath)
  if (template === request) return true
  if (!template.includes('{')) return false
  const pattern = template
    .split('/')
    .map((segment) =>
      /^\{[^}]*\}$/.test(segment) ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('/')
  return new RegExp(`^${pattern}$`).test(request)
}

/**
 * Picks the discovered operation that a built request actually targets. An exact path wins over a
 * templated one, so a collection read is never audited against its own `/{id}` detail operation.
 */
export function resolveDeclaredOperation<TOperation extends DeclaredParameterOperation>(
  operations: readonly TOperation[] | null | undefined,
  request: { method: string; path: string }
): TOperation | null {
  if (!operations?.length) return null
  const method = request.method.trim().toUpperCase()
  const sameMethod = operations.filter(
    (operation) =>
      String(operation.method ?? '')
        .trim()
        .toUpperCase() === method
  )
  return (
    sameMethod.find((operation) => normalizePath(operation.path) === normalizePath(request.path)) ??
    sameMethod.find((operation) => pathTemplateMatches(operation.path, request.path)) ??
    null
  )
}

/**
 * The query parameter names the operation declares, or `null` when the discovery says nothing.
 *
 * An empty result is reported as `null` rather than as "declares nothing": a discovery that
 * captured only path parameters, or an empty `parameters` array, is thin metadata — treating it as
 * an authoritative empty set would drop `limit`/`sortfield` from every read and take a working
 * capability offline.
 */
export function declaredQueryParameters(
  operation: DeclaredParameterOperation | null | undefined
): ReadonlySet<string> | null {
  const parameters = operation?.schema_json?.parameters
  if (!Array.isArray(parameters) || parameters.length === 0) return null
  const names = new Set<string>()
  for (const parameter of parameters) {
    if (!parameter || typeof parameter !== 'object' || Array.isArray(parameter)) continue
    const candidate = parameter as { in?: unknown; name?: unknown }
    if (String(candidate.in ?? '').toLowerCase() !== 'query') continue
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
    if (name) names.add(name)
  }
  return names.size > 0 ? names : null
}

/** Audits every key of an outgoing query against the operation's declared query parameters. */
export function auditQuery(
  query: Readonly<Record<string, unknown>>,
  operation: DeclaredParameterOperation | null | undefined
): DeclaredQueryAudit {
  const declared = declaredQueryParameters(operation)
  if (!declared) return { undeclared: [], unknown_surface: true }
  return {
    undeclared: Object.keys(query)
      .filter((key) => !declared.has(key))
      .sort(),
    unknown_surface: false,
  }
}
