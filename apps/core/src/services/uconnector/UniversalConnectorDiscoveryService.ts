import { createHash } from 'node:crypto'
import { assessMcpOperation } from './OperationEffectClassifier'
import { listMcpTools } from './mcp'
import {
  assertOpenApiServerMatches,
  documentFetchOptions,
  documentedSevdeskInvoiceParameters,
  mergeOpenApiParameters,
  readOpenApiDocument,
} from './discoveryDocument'
import {
  NormalizedUconnectorResource,
  UconnectorDiscoveryResult,
  UconnectorResourceOperation,
} from './types'
import {
  UniversalConnectorHttpClient,
  UconnectorHttpAuth,
  type UconnectorLogContext,
  universalConnectorHttpClient,
} from './UniversalConnectorHttpClient'

// postman-collection ships runtime support but no package-level typings entry.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Collection } = require('postman-collection') as {
  Collection: new (definition?: any) => { toJSON(): any }
}

interface DiscoveryInput {
  baseUrl: string
  auth: UconnectorHttpAuth
  headers?: Record<string, string>
  openapiUrl?: string | null
  postmanUrl?: string | null
  docsUrl?: string | null
  mcpUrl?: string | null
  logContext?: UconnectorLogContext
  authorizeMcp?: () => Promise<void>
}

function normalizeKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80)
}

function titleize(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
    .trim()
}

function resourceFromPath(path: string): string {
  const segment = path
    .split('/')
    .filter(Boolean)
    .find((part) => !part.startsWith('{') && !part.startsWith(':'))

  return normalizeKey(segment || 'root') || 'root'
}

function mergeResource(
  map: Map<string, NormalizedUconnectorResource>,
  key: string,
  resource: Omit<NormalizedUconnectorResource, 'resource_key' | 'display_name'>
): void {
  const resourceKey = normalizeKey(key) || 'resource'
  const existing = map.get(resourceKey)
  if (!existing) {
    map.set(resourceKey, {
      resource_key: resourceKey,
      display_name: titleize(resourceKey),
      ...resource,
      operations_json: resource.operations_json,
      schema_json: resource.schema_json ?? {},
      raw_json: resource.raw_json ?? {},
    })
    return
  }

  existing.operations_json = [...existing.operations_json, ...resource.operations_json]
  if (!existing.sample_path && resource.sample_path) existing.sample_path = resource.sample_path
  existing.schema_json = {
    ...existing.schema_json,
    ...(resource.schema_json ?? {}),
  }
}

function pathFromPostmanUrl(url: any): string {
  if (typeof url === 'string') {
    try {
      return new URL(url).pathname || '/'
    } catch {
      return url.startsWith('/') ? url : `/${url}`
    }
  }

  if (Array.isArray(url?.path)) {
    return `/${url.path.filter(Boolean).join('/')}`
  }

  if (typeof url?.raw === 'string') {
    try {
      return new URL(url.raw).pathname || '/'
    } catch {
      return url.raw.startsWith('/') ? url.raw : `/${url.raw}`
    }
  }

  return '/'
}

function collectPostmanItems(items: any[], output: any[] = []): any[] {
  for (const item of items) {
    if (item?.item) {
      collectPostmanItems(item.item, output)
      continue
    }
    if (item?.request) {
      output.push(item)
    }
  }
  return output
}

export class UniversalConnectorDiscoveryService {
  constructor(
    private readonly httpClient: UniversalConnectorHttpClient = universalConnectorHttpClient
  ) {}

  async discover(input: DiscoveryInput): Promise<UconnectorDiscoveryResult> {
    if (input.mcpUrl) return this.discoverMcp(input, input.mcpUrl)

    if (input.openapiUrl) {
      return this.discoverOpenApi(input)
    }

    if (input.postmanUrl) {
      return this.discoverPostman(input)
    }

    if (input.docsUrl) {
      return {
        source_type: 'html_docs',
        source_url: input.docsUrl,
        status: 'needs_approval',
        resources: [],
        result_json: {
          message:
            'Official HTML docs parsing requires explicit user approval before AI-assisted extraction runs.',
        },
      }
    }

    return {
      source_type: 'manual',
      source_url: null,
      status: 'failed',
      resources: [],
      error_json: {
        message: 'No OpenAPI, Postman, or official docs source configured.',
      },
    }
  }

  private async discoverMcp(input: DiscoveryInput, endpoint: string): Promise<UconnectorDiscoveryResult> {
    const tools = await listMcpTools(this.httpClient, endpoint, {
      auth: input.auth, headers: input.headers, logContext: input.logContext,
    }, input.authorizeMcp)
    const retrievedAt = new Date().toISOString()
    return {
      source_type: 'mcp',
      source_url: endpoint,
      status: 'completed',
      resources: tools.map(tool => ({
        // The provider name is display data. An exact opaque key avoids collisions with
        // REST resources or different MCP names that normalize to the same spelling.
        resource_key: `mcp_${createHash('sha256').update(tool.name).digest('hex')}`,
        display_name: tool.name,
        description: tool.description,
        source_type: 'mcp',
        operations_json: [assessMcpOperation({
          method: 'MCP',
          path: `/${encodeURIComponent(tool.name)}`,
          operation_id: tool.name,
          description: tool.description,
          schema_json: { input_schema: tool.inputSchema, read_only_hint: tool.annotations?.readOnlyHint === true },
        }, tool.annotations?.readOnlyHint === true, endpoint, retrievedAt)],
      })),
      result_json: { tool_count: tools.length },
    }
  }

  async discoverOpenApi(input: DiscoveryInput): Promise<UconnectorDiscoveryResult> {
    const response = await this.httpClient.fetchUrl<Record<string, any>>(input.openapiUrl!, {
      ...documentFetchOptions(input.baseUrl, input.openapiUrl!, input.auth, input.headers),
      maxBytes: 4_000_000,
    })

    if (!response.ok) {
      return {
        source_type: 'openapi', source_url: input.openapiUrl, status: 'failed', resources: [],
        error_json: { code: 'DISCOVERY_SOURCE_HTTP_ERROR', status: response.status, message: 'The OpenAPI source could not be read.' },
      }
    }
    const { document, validation_error } = await readOpenApiDocument(response.data)
    assertOpenApiServerMatches(document, input.baseUrl, response.url || input.openapiUrl!)
    const paths = (document as any).paths ?? {}
    const resources = new Map<string, NormalizedUconnectorResource>()

    for (const [path, methods] of Object.entries(paths)) {
      if (!methods || typeof methods !== 'object') continue
      for (const [method, operation] of Object.entries(methods as Record<string, any>)) {
        const normalizedMethod = method.toUpperCase()
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(normalizedMethod)) continue
        if (!operation || typeof operation !== 'object' || Array.isArray(operation)) continue
        const parameters = documentedSevdeskInvoiceParameters(
          document, input.baseUrl, response.url || input.openapiUrl!, normalizedMethod, path,
          mergeOpenApiParameters((methods as Record<string, any>).parameters, operation.parameters)
        )
        const tags = Array.isArray(operation?.tags) ? operation.tags : []
        const resourceKey = normalizeKey(String(tags[0] || resourceFromPath(path)))
        const op: UconnectorResourceOperation = {
          method: normalizedMethod,
          path,
          operation_id: operation?.operationId ?? null,
          summary: operation?.summary ?? null,
          description: operation?.description ?? null,
          documentation: {
            source_url: response.url || input.openapiUrl!,
            retrieved_at: new Date().toISOString(),
            excerpt: [operation?.summary, operation?.description].filter(Boolean).join('\n'),
          },
          schema_json: {
            parameters,
            requestBody: operation?.requestBody ?? null,
            responses: operation?.responses ?? {},
            security: operation?.security ?? (document as any).security ?? [],
            security_schemes:
              (document as any).components?.securitySchemes ??
              (document as any).securityDefinitions ??
              {},
          },
        }

        mergeResource(resources, resourceKey, {
          source_type: 'openapi',
          description: operation?.description ?? null,
          sample_path: normalizedMethod === 'GET' ? path : null,
          operations_json: [op],
          schema_json: {
            parameters,
            requestBody: operation?.requestBody ?? null,
            responses: operation?.responses ?? {},
            security: operation?.security ?? (document as any).security ?? [],
            security_schemes:
              (document as any).components?.securitySchemes ??
              (document as any).securityDefinitions ??
              {},
          },
          raw_json: { path, method, operation },
        })
      }
    }

    return {
      source_type: 'openapi',
      source_url: input.openapiUrl,
      status: resources.size ? 'completed' : 'failed',
      resources: Array.from(resources.values()),
      ...(resources.size ? {} : { error_json: { code: 'DISCOVERY_NO_OPERATIONS', message: 'The OpenAPI source contains no supported operations.' } }),
      result_json: {
        title: (document as any).info?.title ?? null,
        version: (document as any).info?.version ?? null,
        openapi: (document as any).openapi ?? (document as any).swagger ?? null,
        servers: document.servers ?? (document.host ? [{ host: document.host, basePath: document.basePath ?? '/' }] : []),
        validation_error,
        validation_mode: validation_error ? 'raw_document_fallback' : 'strict',
      },
    }
  }

  async discoverPostman(input: DiscoveryInput): Promise<UconnectorDiscoveryResult> {
    const response = await this.httpClient.fetchUrl<Record<string, any>>(input.postmanUrl!, {
      ...documentFetchOptions(input.baseUrl, input.postmanUrl!, input.auth, input.headers),
      maxBytes: 4_000_000,
    })
    if (!response.ok) {
      return {
        source_type: 'postman', source_url: input.postmanUrl, status: 'failed', resources: [],
        error_json: { code: 'DISCOVERY_SOURCE_HTTP_ERROR', status: response.status, message: 'The Postman source could not be read.' },
      }
    }
    const collection = new Collection(response.data as any)
    const raw = collection.toJSON() as any
    const items = collectPostmanItems(raw.item ?? [])
    const resources = new Map<string, NormalizedUconnectorResource>()

    for (const item of items) {
      const request = item.request
      const path = pathFromPostmanUrl(request.url)
      const method = String(request.method || 'GET').toUpperCase()
      const resourceKey = resourceFromPath(path)
      mergeResource(resources, resourceKey, {
        source_type: 'postman',
        description: item.description?.content ?? item.description ?? null,
        sample_path: method === 'GET' ? path : null,
        operations_json: [
          {
            method,
            path,
            operation_id: normalizeKey(item.name || `${method}_${path}`),
            summary: item.name ?? null,
            description: request.description?.content ?? request.description ?? item.description?.content ?? item.description ?? null,
            documentation: {
              source_url: response.url || input.postmanUrl!,
              retrieved_at: new Date().toISOString(),
              excerpt: [item.name, request.description?.content ?? request.description,
                item.description?.content ?? item.description].filter((value) => typeof value === 'string').join('\n'),
            },
            schema_json: {
              headers: request.header ?? [],
              query: request.url?.query ?? [],
              body: request.body ?? null,
            },
          },
        ],
        schema_json: {
          headers: request.header ?? [],
          query: request.url?.query ?? [],
          body: request.body ?? null,
        },
        raw_json: item,
      })
    }

    return {
      source_type: 'postman',
      source_url: input.postmanUrl,
      status: resources.size ? 'completed' : 'failed',
      resources: Array.from(resources.values()),
      ...(resources.size ? {} : { error_json: { code: 'DISCOVERY_NO_OPERATIONS', message: 'The Postman source contains no supported operations.' } }),
      result_json: {
        name: raw.info?.name ?? null,
        schema: raw.info?.schema ?? null,
      },
    }
  }
}

export const universalConnectorDiscoveryService = new UniversalConnectorDiscoveryService()
