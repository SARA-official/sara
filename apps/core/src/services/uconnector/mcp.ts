import { isDeepStrictEqual } from 'node:util'
import {
  redactUconnectorCredentialFromData,
  type UniversalConnectorHttpClient,
  type UconnectorFetchOptions,
} from './UniversalConnectorHttpClient'

export interface McpToolIdentity {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

export interface McpTool extends McpToolIdentity {
  annotations?: { readOnlyHint?: boolean }
}

const initialProtocolVersion = '2025-06-18'
const modernProtocolVersion = '2026-07-28'
const supportedVersions = new Set([
  '2025-03-26', initialProtocolVersion, '2025-11-25', modernProtocolVersion,
])
const clientInfo = { name: 'SARA', version: '1.0.0' }
const maxDiscoveryResponseBytes = 512 * 1024
const maxListPages = 4
const protocolHeaders = new Set([
  'accept', 'content-type', 'mcp-method', 'mcp-name', 'mcp-protocol-version', 'mcp-session-id',
])

type McpMethod = 'initialize' | 'notifications/initialized' | 'tools/list' | 'tools/call'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function encodeMcpName(name: string): string {
  const visibleAscii = /^[\t -~]+$/.test(name) && name.trim() === name
  const looksEncoded = name.startsWith('=?base64?') && name.endsWith('?=')
  return visibleAscii && !looksEncoded ? name : `=?base64?${Buffer.from(name).toString('base64')}?=`
}

async function openSession(
  http: UniversalConnectorHttpClient,
  endpoint: string,
  options: UconnectorFetchOptions,
  authorize?: () => Promise<void>
) {
  const authHeader = options.auth?.headerName?.toLowerCase()
  if (options.auth?.mode === 'api_key_header' && authHeader && protocolHeaders.has(authHeader)) {
    throw new Error('MCP_INVALID_AUTH_HEADER: The configured header is reserved by MCP.')
  }
  const staticHeaders = Object.fromEntries(Object.entries(options.headers ?? {})
    .filter(([name]) => !protocolHeaders.has(name.toLowerCase())))
  let version: string | undefined
  let sessionId: string | null = null
  let requestId = 0

  async function request(method: McpMethod, params: Record<string, unknown> = {}) {
    const id = method === 'notifications/initialized' ? null : ++requestId
    const modern = version === modernProtocolVersion
    const headers: Record<string, string> = {
      ...staticHeaders,
      accept: 'application/json, text/event-stream',
    }
    if (version) headers['mcp-protocol-version'] = version
    if (sessionId) headers['mcp-session-id'] = sessionId
    if (modern) {
      headers['mcp-method'] = method
      if (method === 'tools/call' && typeof params.name === 'string') {
        headers['mcp-name'] = encodeMcpName(params.name)
      }
      params = {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientInfo': clientInfo,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      }
    }

    const response = await http.fetchUrl<unknown>(endpoint, {
      ...options,
      method: 'POST',
      ...(method === 'tools/call' ? {} : { maxBytes: maxDiscoveryResponseBytes }),
      maxRedirects: 0,
      headers,
      mcp: { responseId: id, authorize },
      body: { jsonrpc: '2.0', ...(id !== null ? { id, params } : {}), method },
    })
    if (!response.ok) {
      throw Object.assign(new Error(`MCP_HTTP_ERROR: The MCP endpoint returned HTTP ${response.status}.`), {
        status: response.status,
      })
    }
    if (id === null) {
      if (response.status !== 202) {
        throw new Error('MCP_INVALID_ACK: The server did not acknowledge initialization.')
      }
      return
    }

    const message = record(response.data)
    if (!message || message.jsonrpc !== '2.0' || message.id !== id || Object.hasOwn(message, 'method')) {
      throw new Error('MCP_INVALID_RESPONSE: The server returned an invalid JSON-RPC response.')
    }
    if (Object.hasOwn(message, 'error')) {
      const code = record(message.error)?.code
      const suffix = typeof code === 'number' && Number.isSafeInteger(code) ? ` (${code})` : ''
      throw new Error(`MCP_RPC_ERROR: ${method} failed at the server${suffix}.`)
    }
    if (!Object.hasOwn(message, 'result')) {
      throw new Error('MCP_RESULT_MISSING: The server omitted the JSON-RPC result.')
    }
    if (method === 'initialize') {
      sessionId = response.mcpSessionId ?? null
      if (sessionId !== null && !/^[!-~]+$/.test(sessionId)) {
        throw new Error('MCP_INVALID_SESSION: The server returned an invalid session identifier.')
      }
    }
    return message.result
  }

  const init = record(await request('initialize', {
    protocolVersion: initialProtocolVersion,
    capabilities: {},
    clientInfo,
  }))
  const negotiated = init?.protocolVersion
  if (typeof negotiated !== 'string' || !supportedVersions.has(negotiated) ||
      !record(record(init?.capabilities)?.tools)) {
    throw new Error('MCP_NEGOTIATION_FAILED: The negotiated protocol or its tools capability is unavailable.')
  }
  version = negotiated
  if (version === modernProtocolVersion) sessionId = null
  else await request('notifications/initialized')

  return {
    request,
    redact(value: unknown) {
      const withoutCredential = redactUconnectorCredentialFromData(value, options.auth)
      return sessionId
        ? redactUconnectorCredentialFromData(withoutCredential, { mode: 'none', apiKey: sessionId })
        : withoutCredential
    },
  }
}

async function listTools(session: Awaited<ReturnType<typeof openSession>>): Promise<McpTool[]> {
  const tools: McpTool[] = []
  const names = new Set<string>()
  const cursors = new Set<string>()
  let cursor: string | undefined

  for (let pageNumber = 0; pageNumber < maxListPages; pageNumber += 1) {
    const page = record(await session.request('tools/list', cursor === undefined ? {} : { cursor }))
    if (!page || !Array.isArray(page.tools)) {
      throw new Error('MCP_INVALID_CATALOG: The server returned an invalid tool list.')
    }
    for (const value of page.tools) {
      const tool = record(value)
      const name = tool?.name
      const inputSchema = record(session.redact(tool?.inputSchema))
      if (typeof name !== 'string' || !name.trim() || session.redact(name) !== name ||
          names.has(name) || !inputSchema || inputSchema.type !== 'object') {
        throw new Error('MCP_INVALID_TOOL: The server returned an invalid or duplicate tool definition.')
      }
      const description = session.redact(tool?.description)
      const readOnlyHint = record(tool?.annotations)?.readOnlyHint
      tools.push({
        name,
        inputSchema,
        ...(typeof description === 'string' ? { description } : {}),
        ...(typeof readOnlyHint === 'boolean' ? { annotations: { readOnlyHint } } : {}),
      })
      names.add(name)
    }
    if (page.nextCursor === undefined || page.nextCursor === null) return tools
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)) {
      throw new Error('MCP_INVALID_CURSOR: The server returned an invalid tool-list cursor.')
    }
    cursor = page.nextCursor
    cursors.add(cursor)
  }
  throw new Error('MCP_CATALOG_INCOMPLETE: The MCP tool list continues after four pages.')
}

export async function listMcpTools(
  http: UniversalConnectorHttpClient,
  endpoint: string,
  options: UconnectorFetchOptions,
  authorize?: () => Promise<void>,
): Promise<McpTool[]> {
  const tools = await listTools(await openSession(http, endpoint, options, authorize))
  await authorize?.()
  return tools
}

export async function callMcpReadTool(
  http: UniversalConnectorHttpClient,
  endpoint: string,
  options: UconnectorFetchOptions,
  tool: McpToolIdentity,
  args: Record<string, unknown>,
  authorize: () => Promise<void>
): Promise<unknown> {
  const session = await openSession(http, endpoint, options, authorize)
  const current = (await listTools(session)).find((candidate) => candidate.name === tool.name)
  if (!current || current.annotations?.readOnlyHint !== true ||
      current.description !== tool.description || !isDeepStrictEqual(current.inputSchema, tool.inputSchema)) {
    throw new Error('MCP_TOOL_CHANGED: Discover the current tool and review its permissions before calling it.')
  }

  const result = record(await session.request('tools/call', { name: current.name, arguments: args }))
  await authorize()
  if (!result || result.isError === true || Object.hasOwn(result, 'inputRequests')) {
    throw new Error('MCP_TOOL_ERROR: The server did not complete the approved read.')
  }
  const content = Array.isArray(result.content) ? result.content : undefined
  const structuredContent = record(result.structuredContent)
  if (!content && !structuredContent) {
    throw new Error('MCP_INVALID_TOOL_RESULT: The server did not return valid tool data.')
  }
  return session.redact({
    ...(content ? { content } : {}),
    ...(structuredContent ? { structuredContent } : {}),
  })
}
