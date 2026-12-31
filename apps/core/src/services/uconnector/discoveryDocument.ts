import SwaggerParser from '@apidevtools/swagger-parser'
import { parse as parseYaml } from 'yaml'
import type { UconnectorHttpAuth, UconnectorFetchOptions } from './UniversalConnectorHttpClient'
import { parseSafeHttpUrl } from './urlSafety'

/** Documentation hosts are not implicitly authorized recipients of API credentials. */
export function documentFetchOptions(
  baseUrl: string,
  documentUrl: string,
  auth: UconnectorHttpAuth,
  headers?: Record<string, string>
): Pick<UconnectorFetchOptions, 'auth' | 'headers'> {
  const api = parseSafeHttpUrl(baseUrl, 'Base URL')
  const document = parseSafeHttpUrl(documentUrl, 'Discovery URL')
  return api.origin === document.origin ? { auth, headers } : { auth: undefined, headers: undefined }
}

export function parseOpenApiDocument(data: unknown): Record<string, any> {
  let parsed = data
  if (typeof data === 'string') {
    const text = data.trim()
    if (!text) throw new Error('OpenAPI document is empty')
    parsed = text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : parseYaml(text)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OpenAPI document must be a JSON or YAML object')
  }
  const document = parsed as Record<string, any>
  if (
    !(typeof document.openapi === 'string' || document.swagger === '2.0') ||
    !document.paths ||
    typeof document.paths !== 'object' ||
    Array.isArray(document.paths)
  ) {
    throw new Error('Discovery source is not an OpenAPI document with a paths object')
  }
  // YAML anchors and dereferencing must not create a value that cannot be stored as JSONB.
  let copy: Record<string, any>
  try {
    copy = JSON.parse(JSON.stringify(document))
  } catch {
    throw new Error('OpenAPI source contains a circular object instead of a JSON reference')
  }
  const pending: unknown[] = [copy]
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object') continue
    for (const [key, child] of Object.entries(value)) {
      // SwaggerParser's default resolvers bypass the protected uConnector transport.
      if (key === '$ref' && (typeof child !== 'string' || (child !== '#' && !child.startsWith('#/')))) {
        throw new Error('External OpenAPI references require a bundled document; no external reference was fetched')
      }
      if (child && typeof child === 'object') pending.push(child)
    }
  }
  return copy
}

export async function readOpenApiDocument(
  data: unknown
): Promise<{ document: Record<string, any>; validation_error: string | null }> {
  const parsed = parseOpenApiDocument(data)
  const options = {
    resolve: { external: false, file: false, http: false },
    dereference: { circular: 'ignore' as const },
  }
  try {
    const document = await SwaggerParser.validate(JSON.parse(JSON.stringify(parsed)), options)
    return { document: document as Record<string, any>, validation_error: null }
  } catch (error) {
    // Keep support for usable provider specs with validation defects. Resolve local refs
    // separately so required parameters are not silently lost on that fallback path.
    const document = await SwaggerParser.dereference(JSON.parse(JSON.stringify(parsed)), options)
    return {
      document: document as Record<string, any>,
      validation_error: error instanceof Error ? error.message.slice(0, 500) : 'OpenAPI validation failed',
    }
  }
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesServer(server: Record<string, any>, baseUrl: URL, sourceUrl: string): boolean {
  if (typeof server.url !== 'string' || !server.url.trim()) return false
  // URL encodes braces in paths and rejects a templated port. Substitute valid markers
  // before URL normalization, then replace only those markers with the variable contract.
  const raw = server.url.trim()
  let prefix = 'saraservariable'
  while (`${raw}${sourceUrl}`.toLowerCase().includes(prefix)) prefix += 'x'
  const authorityStart = raw.includes('://') ? raw.indexOf('://') + 3 : raw.startsWith('//') ? 2 : -1
  const authorityEnd = authorityStart < 0 ? -1 : raw.slice(authorityStart).search(/[/?#]/)
  const end = authorityEnd < 0 ? raw.length : authorityStart + authorityEnd
  const markers: { token: string; name: string; port: boolean }[] = []
  const substituted = raw.replace(/\{([^}]+)\}/g, (placeholder: string, name: string, offset: number) => {
    const port = authorityStart >= 0 && offset > authorityStart && offset < end && raw[offset - 1] === ':'
    const token = port ? '65535' : `${prefix}${markers.length}x`
    markers.push({ token, name, port })
    return token
  })
  const normalized = new URL(substituted, sourceUrl)
  normalized.hostname = normalized.hostname.toLowerCase()
  let pattern = escapePattern(normalized.toString().replace(/\/+$/, ''))
  for (const marker of markers) {
    const definition = server.variables?.[marker.name]
    const allowed = Array.isArray(definition?.enum) ? definition.enum : null
    const variablePattern = allowed?.length
      ? `(?:${allowed.map((item: unknown) => escapePattern(String(item))).join('|')})`
      : '[A-Za-z0-9._~-]+'
    const token = marker.port ? `:${marker.token}` : marker.token
    pattern = pattern.replace(escapePattern(token), () => `${marker.port ? ':' : ''}${variablePattern}`)
  }
  const candidates = [baseUrl.toString()]
  if (!baseUrl.port) {
    // URL removes an explicit default port; it must still satisfy a declared port variable.
    const defaultPort = baseUrl.protocol === 'https:' ? '443' : '80'
    candidates.push(`${baseUrl.protocol}//${baseUrl.hostname}:${defaultPort}${baseUrl.pathname}${baseUrl.search}${baseUrl.hash}`)
  }
  return candidates.some((candidate) => new RegExp(`^${pattern}$`).test(candidate.replace(/\/+$/, '')))
}

/** Compare API servers, not the documentation host, with the configured API base. */
export function assertOpenApiServerMatches(
  document: Record<string, any>,
  baseUrl: string,
  sourceUrl: string
): void {
  const base = parseSafeHttpUrl(baseUrl, 'Base URL')
  const declarations: Record<string, any>[][] = []
  const rootServers = Array.isArray(document.servers) ? document.servers : []
  if (document.swagger === '2.0' && typeof document.host === 'string') {
    const schemes = Array.isArray(document.schemes) && document.schemes.length
      ? document.schemes
      : [new URL(sourceUrl).protocol.replace(':', '')]
    declarations.push(schemes.map((scheme: string) => ({ url: `${scheme}://${document.host}${document.basePath || '/'}` })))
  }
  for (const item of Object.values(document.paths) as Record<string, any>[]) {
    if (!item || typeof item !== 'object') continue
    for (const [method, operation] of Object.entries(item)) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue
      const servers = Array.isArray(operation?.servers)
        ? operation.servers
        : Array.isArray(item.servers) ? item.servers : rootServers
      if (servers.length) declarations.push(servers)
    }
  }
  if (!declarations.length && rootServers.length) declarations.push(rootServers)
  for (const servers of declarations) {
    const matches = servers.some((server) => {
      try { return matchesServer(server, base, sourceUrl) } catch { return false }
    })
    if (!matches) {
      throw new Error('OpenAPI server does not match the configured API base URL; select the matching specification or correct the API base')
    }
  }
}

export function mergeOpenApiParameters(pathParameters: unknown, operationParameters: unknown): any[] {
  const merged = new Map<string, any>()
  for (const parameters of [pathParameters, operationParameters]) {
    if (!Array.isArray(parameters)) continue
    for (const parameter of parameters) {
      if (!parameter || typeof parameter !== 'object') continue
      const identity = `${parameter.in}:${parameter.name}`
      merged.set(identity, parameter)
    }
  }
  return Array.from(merged.values())
}

/** Reviewed metadata correction for query fields documented in prose by sevDesk. */
export function documentedSevdeskInvoiceParameters(
  document: Record<string, any>,
  baseUrl: string,
  sourceUrl: string,
  method: string,
  path: string,
  parameters: any[]
): any[] {
  if (
    new URL(sourceUrl).href !== 'https://api.sevdesk.de/openapi.yaml' ||
    new URL(baseUrl).href.replace(/\/+$/, '') !== 'https://my.sevdesk.de/api/v1' ||
    method !== 'GET' || path !== '/Invoice'
  ) return parameters
  const intro = String(document.info?.description ?? '')
  const tags: any[] = Array.isArray(document.tags) ? document.tags : []
  const invoiceIndex = tags.findIndex((tag) => tag?.name === 'Invoice')
  const invoice = tags[invoiceIndex]
  const definitions = [
    { name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 1000 }, text: intro, section: '/info/description' },
    { name: 'offset', schema: { type: 'integer', minimum: 0 }, text: intro, section: '/info/description' },
    { name: 'countAll', schema: { type: 'boolean' }, text: intro, section: '/info/description' },
    { name: 'embed', schema: { type: 'string' }, text: intro, section: '/info/description' },
    { name: 'showAll', schema: { type: 'boolean' }, text: String(invoice?.description ?? ''), section: `/tags/${invoiceIndex}/description` },
    { name: 'fulltextSearch', schema: { type: 'string' }, text: String(invoice?.description ?? ''), section: `/tags/${invoiceIndex}/description` },
  ]
  const result = [...parameters]
  for (const definition of definitions) {
    if (!definition.text.includes(definition.name) || result.some((item) => item?.in === 'query' && item?.name === definition.name)) continue
    result.push({
      name: definition.name,
      in: 'query',
      required: false,
      schema: definition.schema,
      'x-sara-parameter-source': `${sourceUrl}#${definition.section}`,
    })
  }
  return result
}
