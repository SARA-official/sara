import { readdir, readFile } from 'fs/promises'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../repositoryPath'

const repoRoot = repositoryPath()
const routesRoot = path.join(repoRoot, 'apps/core/src/routes')
const middlewareRoot = path.join(repoRoot, 'apps/core/src/middleware')
const serverFile = path.join(repoRoot, 'apps/core/src/server.ts')

// Guards that are not declared in `apps/core/src/middleware`. `requireServiceRoleKey` is
// route-local by history — byte-identical copies in `outbound-send.ts` and `assets.ts`. Once it
// moves into a shared module the derivation below covers it and this list can shrink.
const GUARDS_DEFINED_OUTSIDE_MIDDLEWARE = ['requireServiceRoleKey']

const PUBLIC_ROUTE_ALLOWLIST = new Set([
  'auth.ts:*',
  // Authenticated by a signed download token rather than by session: the handler rejects an
  // unverifiable token and scopes the lookup to the tenant carried in its payload
  // (`AssetService.getDownloadFileByToken:1993,2014`). Listed explicitly because it previously
  // satisfied this check only by sitting close enough to the next registration's guard.
  'assets.ts:GET:/api/assets/:id/file',
  'calendar.ts:GET:/api/calendar/health',
  'integrations-google.ts:GET:/api/integrations/google/callback',
  'integrations-microsoft.ts:GET:/api/integrations/microsoft/callback',
  'integrations-telegram.ts:POST:/api/integrations/telegram/webhook',
  // Internal plugin-gateway resolution routes: not session-authenticated by design. The plugin's
  // own `onRequest` hook runs first for every route it registers and refuses anything that is not
  // loopback without forwarding headers, then requires the `SARA_PLUGIN_GATEWAY_CORE_TOKEN`
  // bearer (constant-time SHA-256 compare), answering 404 or 503 otherwise
  // (`plugins-gateway-internal.ts`, `admitsInternalGatewayRequest` + `checkServiceCredential`).
  'plugins-gateway-internal.ts:*',
  // Internal plugin-runner RPC routes (TD-046 S2): not session-authenticated by design. They use the
  // same shared guard as the gateway (`plugins/internal-service/guard.ts`,
  // `registerInternalServiceGuard`): loopback without forwarding headers, then the
  // `SARA_PLUGIN_RUNNER_CORE_TOKEN` bearer (constant-time SHA-256 compare), 404 or 503 otherwise;
  // every call is then authorized per claim token by `plugins/runner-service/rpc-service.ts`.
  'plugins-runner-internal.ts:*',
  // Dev-control host bridge ingress: authenticated by an Ed25519 host signature over the canonical
  // request (enrolled host + key id, body hash, clock skew, single-use nonce reserved only after the
  // signature verifies) rather than by a user session, and refused with 503 outside the dev-preview
  // Core identity (`hostBridgeAllowed`, apps/core/src/plugins/host-bridge/config.ts).
  'plugins-host-bridge.ts:POST:/bridge/v1/heartbeat',
  'plugins-host-bridge.ts:POST:/bridge/v1/commands/result',
])

interface RouteRegistration {
  file: string
  method: string
  path: string
  snippet: string
}

async function listTypeScriptFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) return listTypeScriptFiles(fullPath)
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) return []
      return [fullPath]
    })
  )
  return files.flat()
}

/**
 * The set of auth guards is derived from the middleware sources rather than listed here, because a
 * hand-maintained mirror of a guard surface goes stale silently: this list previously named 11
 * identifiers while `settingsCapabilities.ts` alone exported 18 capability guards, so a route
 * guarded only by an unlisted one was reported as unguarded.
 */
async function deriveAuthGuards(): Promise<Set<string>> {
  const files = await listTypeScriptFiles(middlewareRoot)
  const sources = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n')
  const guards = new Set<string>(GUARDS_DEFINED_OUTSIDE_MIDDLEWARE)

  // Exported functions with the Fastify preHandler shape. This deliberately excludes helpers like
  // `requireAdmin(user)`, which throws on a user object and is not usable as a preHandler.
  for (const match of sources.matchAll(
    /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(\s*request\s*:\s*FastifyRequest/g
  )) {
    guards.add(match[1])
  }

  // Exported constants produced by the workspace-capability factory. The factory itself is not a
  // guard, so it is matched as a call, never as a bare identifier.
  for (const match of sources.matchAll(
    /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*requireWorkspaceCapability\s*\(/g
  )) {
    guards.add(match[1])
  }

  // Exported constants aliasing an already-known guard, to a fixed point.
  let changed = true
  while (changed) {
    changed = false
    for (const match of sources.matchAll(
      /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*$/gm
    )) {
      if (guards.has(match[2]) && !guards.has(match[1])) {
        guards.add(match[1])
        changed = true
      }
    }
  }

  return guards
}

/** Local aliases within one route file, e.g. `const guard = injected ?? requireAuth`. */
function resolveLocalAliases(source: string, guards: ReadonlySet<string>): Set<string> {
  const aliases = new Set(guards)
  let changed = true
  while (changed) {
    changed = false
    for (const match of source.matchAll(
      /const\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*?\?\?\s*([A-Za-z_$][\w$]*)/g
    )) {
      if (aliases.has(match[2]) && !aliases.has(match[1])) {
        aliases.add(match[1])
        changed = true
      }
    }
    for (const match of source.matchAll(
      /const\s+([A-Za-z_$][\w$]*)\s*=\s*\[\s*([A-Za-z_$][\w$]*)\s*\]/g
    )) {
      if (aliases.has(match[2]) && !aliases.has(match[1])) {
        aliases.add(match[1])
        changed = true
      }
    }
  }
  return aliases
}

function hasModuleAuthHook(source: string, authAliases: ReadonlySet<string>): boolean {
  const match = source.match(
    /fastify\.addHook\s*\(\s*['"]preHandler['"]\s*,\s*([A-Za-z_$][\w$]*)\s*\)/
  )
  return match !== null && authAliases.has(match[1])
}

/** Reads a balanced `[...]` or `{...}` starting at `open`, returning the inner text. */
function readBalanced(source: string, open: number): string | null {
  const closing: Record<string, string> = { '[': ']', '{': '}', '(': ')' }
  const opener = source[open]
  const closer = closing[opener]
  if (!closer) return null
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (char === opener) depth += 1
    else if (char === closer) {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  return null
}

/**
 * The preHandler value of a route registration, or null when the route declares none. Scoping the
 * search to the preHandler itself — rather than to a fixed window of surrounding source — means a
 * guard named anywhere else in the handler body can no longer satisfy the check.
 */
function preHandlerOf(snippet: string): string | null {
  const match = snippet.match(/\bpreHandler\s*:\s*/)
  if (match?.index === undefined) return null
  const valueStart = match.index + match[0].length
  const value =
    snippet[valueStart] === '['
      ? readBalanced(snippet, valueStart)
      : (snippet.slice(valueStart).match(/^([A-Za-z_$][\w$.]*)/)?.[1] ?? null)
  // Comments are stripped so that a guard named only in a comment cannot satisfy the check.
  return value === null ? null : value.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
}

function extractRoutes(source: string, file: string): RouteRegistration[] {
  const registrations: RouteRegistration[] = []
  const routeCall = /fastify\.(get|post|put|patch|delete)\s*\(/g
  for (const match of source.matchAll(routeCall)) {
    // The route's own argument list, not a fixed window of following source: a window can reach
    // into the next registration and let one route's guard vouch for its neighbour.
    const argumentsStart = match.index + match[0].length - 1
    const snippet = readBalanced(source, argumentsStart) ?? ''
    const pathMatch = snippet.match(/^\s*['"`]([^'"`]+)['"`]/)
    registrations.push({
      file,
      method: match[1].toUpperCase(),
      path: pathMatch?.[1] || '<dynamic>',
      snippet,
    })
  }
  return registrations
}

/**
 * The preHandler governing a route, following one indirection: routes registered with a shared
 * options constant — `fastify.get(path, startRouteOptions, handler)` — carry their guard on that
 * constant rather than inline.
 */
function preHandlerForRoute(route: RouteRegistration, source: string): string | null {
  const inline = preHandlerOf(route.snippet)
  if (inline !== null) return inline

  const optionsReference = route.snippet.match(/^\s*['"`][^'"`]*['"`]\s*,\s*([A-Za-z_$][\w$]*)\s*,/)
  if (!optionsReference) return null

  const declaration = new RegExp(`const\\s+${optionsReference[1]}\\s*(?::[^=]*?)?=\\s*`, 'u').exec(
    source
  )
  if (!declaration) return null

  const objectStart = declaration.index + declaration[0].length
  if (source[objectStart] !== '{') return null
  const body = readBalanced(source, objectStart)
  return body === null ? null : preHandlerOf(body)
}

/**
 * Route modules that receive their guards as registration options reference them as
 * `options.readGuard` rather than by name, so the guard cannot be read from the route file alone.
 * This resolves such a reference against the `server.register(...)` call that supplies it, and
 * fails closed: anything it cannot resolve is a violation, never a pass.
 */
class InjectedGuardResolver {
  private constructor(
    private readonly serverSource: string,
    private readonly guards: ReadonlySet<string>
  ) {}

  static async create(guards: ReadonlySet<string>): Promise<InjectedGuardResolver> {
    return new InjectedGuardResolver(await readFile(serverFile, 'utf8'), guards)
  }

  /** The plugin identifiers `server.ts` imports from a given route file. */
  private importedPluginNames(routeFileRelative: string): string[] {
    const modulePath = `./routes/${routeFileRelative.replace(/\.ts$/u, '')}`
    const names: string[] = []
    for (const match of this.serverSource.matchAll(
      /import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g
    )) {
      if (match[2] !== modulePath) continue
      for (const specifier of match[1].split(',')) {
        const name = specifier
          .trim()
          .split(/\s+as\s+/u)
          .pop()
          ?.trim()
        if (name) names.push(name)
      }
    }
    return names
  }

  /** The options object literal passed to `server.register(plugin, { ... })`. */
  private registrationOptions(pluginName: string): string | null {
    const call = new RegExp(`register\\s*\\(\\s*${pluginName}\\s*,\\s*`, 'u').exec(
      this.serverSource
    )
    if (!call) return null
    const objectStart = call.index + call[0].length
    if (this.serverSource[objectStart] !== '{') return null
    return readBalanced(this.serverSource, objectStart)
  }

  /** Resolves a dotted slot path such as `readGuard` or `guards.tenantRead` to its assigned value. */
  private lookupSlot(optionsSource: string, slotPath: string[]): string | null {
    let current = optionsSource
    for (let depth = 0; depth < slotPath.length; depth += 1) {
      const key = slotPath[depth]
      const assignment = new RegExp(`(^|[,{\\s])${key}\\s*:\\s*`, 'u').exec(current)
      if (!assignment) return null
      const valueStart = assignment.index + assignment[0].length
      if (depth === slotPath.length - 1) {
        const identifier = current.slice(valueStart).match(/^([A-Za-z_$][\w$]*)/)
        return identifier ? identifier[1] : null
      }
      const nested = readBalanced(current, valueStart)
      if (nested === null) return null
      current = nested
    }
    return null
  }

  /** Whether an `options.x`-style reference in a route file resolves to a known auth guard. */
  resolvesToGuard(routeFileRelative: string, reference: string): boolean {
    const parts = reference.split('.')
    if (parts.length < 2) return false
    const slotPath = parts.slice(1)
    return this.importedPluginNames(routeFileRelative).some((pluginName) => {
      const options = this.registrationOptions(pluginName)
      if (options === null) return false
      const assigned = this.lookupSlot(options, slotPath)
      return assigned !== null && this.guards.has(assigned)
    })
  }
}

function routeHasAuthGuard(
  route: RouteRegistration,
  source: string,
  authAliases: ReadonlySet<string>,
  resolver: InjectedGuardResolver
): boolean {
  const preHandler = preHandlerForRoute(route, source)
  if (preHandler === null) return false

  const references = [...preHandler.matchAll(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g)].map(
    (match) => match[0]
  )
  return references.some((reference) =>
    reference.includes('.')
      ? resolver.resolvesToGuard(route.file, reference)
      : authAliases.has(reference)
  )
}

function isPublicAllowlisted(route: RouteRegistration): boolean {
  return (
    PUBLIC_ROUTE_ALLOWLIST.has(`${route.file}:*`) ||
    PUBLIC_ROUTE_ALLOWLIST.has(`${route.file}:${route.method}:${route.path}`)
  )
}

describe('Core route auth guardrails', () => {
  it('derives the auth guard set from the middleware sources', async () => {
    const guards = await deriveAuthGuards()

    // Anchors: one hook function, one alias of a hook, one capability-factory product, and the
    // route-local key guard. A derivation that silently stops matching fails here rather than
    // shrinking the guard set and passing every route.
    for (const expected of [
      'requireAuthHook',
      'requireAuth',
      'requireWorkspaceSettingsRead',
      'requireWorkspaceAiRuntimeManage',
      'requireServiceRoleKey',
    ]) {
      expect(guards.has(expected)).toBe(true)
    }

    // `requireAdmin(user)` asserts on a user object and would silently pass routes that name it.
    expect(guards.has('requireAdmin')).toBe(false)
    // The capability factory is not itself a guard.
    expect(guards.has('requireWorkspaceCapability')).toBe(false)
  })

  it('requires an explicit auth preHandler or public allowlist for every route registration', async () => {
    const guards = await deriveAuthGuards()
    const resolver = await InjectedGuardResolver.create(guards)
    const files = await listTypeScriptFiles(routesRoot)
    const violations: string[] = []

    for (const filePath of files) {
      const source = await readFile(filePath, 'utf8')
      const rel = path.relative(routesRoot, filePath)
      const authAliases = resolveLocalAliases(source, guards)
      if (hasModuleAuthHook(source, authAliases)) continue

      for (const route of extractRoutes(source, rel)) {
        if (routeHasAuthGuard(route, source, authAliases, resolver) || isPublicAllowlisted(route))
          continue
        violations.push(`${rel}: ${route.method} ${route.path}`)
      }
    }

    expect(violations).toEqual([])
  })
})
