import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { getPublicAppUrl } from '../utils/publicUrls'
import { resolveConfiguredSaraChatLink } from '../utils/saraChatLinks'
import dns from 'dns/promises'
import net from 'net'
import { XMLValidator } from 'fast-xml-parser'
import { findExternalSvgReferences } from '../artifacts/render/svgToPng'
import { decodeHtmlEntities } from '../utils/decodeHtmlEntities'
import { browserRunnerSupervisor } from './browser/BrowserRunnerSupervisor'
import type { BrowseOperation } from './browser/BrowserRunnerContract'

export type WebPageRenderMode = 'auto' | 'never' | 'force'
export type WebPageExtractionMethod = 'http_html' | 'http_text' | 'browser_text'
export type WebPageReadErrorCode =
  | 'URL_BLOCKED'
  | 'FETCH_FAILED'
  | 'UNSUPPORTED_CONTENT'
  | 'EXTRACTION_FAILED'
  | 'INVALID_CURSOR'
  | 'SECTION_NOT_FOUND'

export interface WebPageReadInput {
  url: string
  purpose?: string | null
  max_chars?: number
  include_links?: boolean
  render_mode?: WebPageRenderMode
  cursor?: string
  section?: string
  section_occurrence?: number
  /**
   * Server-side option, not part of the model-visible tool schema: also report image URLs the
   * page itself declares as its logo/icon. The stripped page text never contains image URLs.
   */
  include_logo_candidates?: boolean
}

export interface WebPageReadContext {
  tenantId: string
  userId?: string | null
}

export interface WebPageReadLink {
  text: string
  url: string
}

export interface WebPageReadSuccess {
  status: 'ok'
  url: string
  final_url: string
  content_type: string | null
  title: string | null
  text: string
  metadata: {
    fetched_at: string
    content_length_bytes: number
    text_length_chars: number
    extraction_method: WebPageExtractionMethod
  }
  links: WebPageReadLink[]
  warnings: string[]
  /** Opaque continuation, emitted only when the service can verify the next exact range. */
  cursor?: string
  coverage?: WebPageTextCoverage
  section?: WebPageSectionSelection
  /** Only with `include_logo_candidates`: image URLs the page declares as logo/icon. */
  logo_candidates?: string[]
}

export interface WebPageTextCoverage {
  content: 'page_text'
  unit: 'unicode_code_points'
  from_char: number
  to_char: number
  total_chars: number
  total_chars_is_complete: boolean
  has_more: boolean
  complete: boolean
  upstream_truncated: boolean
  continuation_available: boolean
}

export interface WebPageBrowserCaptureInput {
  url: string
  max_chars?: number
  include_links?: boolean
  operation?: BrowseOperation
  full_page?: boolean
  cursor?: string
  section?: string
  section_occurrence?: number
}

export interface WebPageSectionSelection {
  requested: string
  selected_occurrence: number
  matches: Array<{ occurrence: number; from_char: number; heading: string }>
}

type PagedWebPageReadResult =
  | (WebPageReadSuccess & { coverage: WebPageTextCoverage; section?: WebPageSectionSelection })
  | WebPageReadFailure

export interface WebPageReadFailure {
  status: 'error'
  url: string
  final_url: string | null
  error_code: WebPageReadErrorCode
  message: string
  retryable: boolean
  warnings: string[]
}

export type WebPageReadResult = WebPageReadSuccess | WebPageReadFailure

export type WebBinaryImageMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'image/avif'
  | 'image/x-icon'
  | 'image/svg+xml'

export type WebBinaryImageReadErrorCode =
  | 'INVALID_CONTEXT'
  | 'URL_BLOCKED'
  | 'FETCH_FAILED'
  | 'UNSUPPORTED_CONTENT'
  | 'RESPONSE_TOO_LARGE'
  | 'EMPTY_RESPONSE'

export interface WebBinaryImageReadInput {
  url: string
  /** A caller may request a smaller limit, but never more than the service-wide safety cap. */
  max_bytes?: number
}

export interface WebBinaryImageReadContext {
  tenantId: string
  userId: string
}

export interface WebBinaryImageReadSuccess {
  status: 'ok'
  url: string
  final_url: string
  content_type: WebBinaryImageMime
  bytes: Buffer
  metadata: {
    fetched_at: string
    content_length_bytes: number
    caller: {
      tenant_id: string
      user_id: string
    }
  }
}

export interface WebBinaryImageReadFailure {
  status: 'error'
  url: string
  final_url: string | null
  error_code: WebBinaryImageReadErrorCode
  message: string
  retryable: boolean
}

export type WebBinaryImageReadResult = WebBinaryImageReadSuccess | WebBinaryImageReadFailure

type FetchLike = typeof fetch
type DnsLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>
type BrowserRead = (
  url: string,
  options: {
    maxChars: number
    includeLinks: boolean
    preserveLineBreaks?: boolean
  }
) => Promise<WebPageReadSuccess>
type CursorSecretProvider = () => Promise<string> | string

export interface WebPageReadServiceOptions {
  fetchImpl?: FetchLike
  dnsLookup?: DnsLookup
  browserRead?: BrowserRead
  now?: () => Date
  cursorSecret?: CursorSecretProvider
}

const DEFAULT_MAX_CHARS = 12_000
const MAX_CHARS = 30_000
export const WEB_BROWSER_PAGE_MAX_CHARS = 200_000
export const WEB_BROWSER_PAGE_DEFAULT_CHARS = 30_000
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
export const WEB_BINARY_IMAGE_MAX_BYTES = 12 * 1024 * 1024
const FETCH_TIMEOUT_MS = 10_000
const BROWSER_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 3
const MIN_USEFUL_TEXT_CHARS = 400
const PUBLIC_PAGE_CURSOR_VERSION = 1
const PUBLIC_PAGE_CURSOR_SHAPE = 'public_page.text.v1'
const PUBLIC_PAGE_CURSOR_PART = /^[A-Za-z0-9_-]+$/
const PUBLIC_PAGE_CURSOR_DIGEST = /^[a-f0-9]{64}$/

interface PublicPageCursorPayload {
  v: 1
  s: typeof PUBLIC_PAGE_CURSOR_SHAPE
  b: string
  g: string
  o: number
}

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'hosted-sara.example',
  'app.hosted-sara.example',
  'api.hosted-sara.example',
  'metadata.google.internal',
])

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.max(min, Math.min(max, parsed))
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function normalizePageText(value: string, preserveLineBreaks: boolean): string {
  return preserveLineBreaks
    ? value.replace(/\r\n?/g, '\n').split('\n').map(normalizeWhitespace).join('\n').trim()
    : normalizeWhitespace(value)
}

function extractTitleFromHtml(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (!match) return null
  const title = normalizeWhitespace(stripHtmlToText(match[1] || ''))
  return title ? title.slice(0, 300) : null
}

function stripHtmlToText(html: string, preserveLineBreaks = false): string {
  const source = preserveLineBreaks ? html
    .replace(/<(?:p|div|section|article|header|main|li|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n') : html
  const text = source
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<\/(p|div|section|article|header|main|li|br|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return normalizePageText(decodeHtmlEntities(text), preserveLineBreaks)
}

function truncateText(value: string, maxChars: number, preserveLineBreaks = false): { text: string; truncated: boolean } {
  const normalized = normalizePageText(value, preserveLineBreaks)
  const characters = Array.from(normalized)
  if (characters.length <= maxChars) return { text: normalized, truncated: false }
  return { text: characters.slice(0, maxChars).join(''), truncated: true }
}

function publicPageCursorBinding(input: {
  context: WebPageReadContext
  url: string
  purpose: string | null
  maxChars: number
  includeLinks: boolean
  renderMode: WebPageRenderMode
  section?: { requested: string; occurrence?: number }
  browserCapture?: {
    operation: BrowseOperation; fullPage: boolean; section?: string; sectionOccurrence?: number
  }
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.context.tenantId.trim().toLowerCase(),
        input.context.userId?.trim().toLowerCase() ?? null,
        input.url,
        input.purpose,
        input.maxChars,
        input.includeLinks,
        input.renderMode,
        PUBLIC_PAGE_CURSOR_SHAPE,
        ...(input.browserCapture ? [['web_browse', input.browserCapture.operation, input.browserCapture.fullPage]] : []),
        ...(input.section
          ? [['section', input.section.requested, input.section.occurrence ?? null]]
          : input.browserCapture?.section
            ? [['section', input.browserCapture.section, input.browserCapture.sectionOccurrence ?? null]] : []),
      ]),
      'utf8'
    )
    .digest('hex')
}

function publicPageGenerationDigest(result: WebPageReadSuccess): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        result.final_url,
        result.content_type,
        result.title,
        result.text,
        result.links,
        result.metadata.extraction_method,
      ]),
      'utf8'
    )
    .digest('hex')
}

function parsePublicPageCursor(token: string): PublicPageCursorPayload | null {
  try {
    const [body, signature, extra] = token.trim().split('.')
    if (
      !body ||
      !signature ||
      extra !== undefined ||
      !PUBLIC_PAGE_CURSOR_PART.test(body) ||
      !PUBLIC_PAGE_CURSOR_PART.test(signature)
    ) {
      return null
    }
    const candidate = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    ) as Partial<PublicPageCursorPayload> | null
    if (
      !candidate ||
      candidate.v !== PUBLIC_PAGE_CURSOR_VERSION ||
      candidate.s !== PUBLIC_PAGE_CURSOR_SHAPE ||
      typeof candidate.b !== 'string' ||
      !PUBLIC_PAGE_CURSOR_DIGEST.test(candidate.b) ||
      typeof candidate.g !== 'string' ||
      !PUBLIC_PAGE_CURSOR_DIGEST.test(candidate.g) ||
      !Number.isSafeInteger(candidate.o) ||
      (candidate.o ?? 0) <= 0
    ) {
      return null
    }
    return candidate as PublicPageCursorPayload
  } catch {
    return null
  }
}

function encodePublicPageCursor(payload: PublicPageCursorPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${signature}`
}

function verifyPublicPageCursor(token: string, secret: string): PublicPageCursorPayload | null {
  const payload = parsePublicPageCursor(token)
  const [body, signature] = token.trim().split('.')
  if (!payload || !body || !signature) return null
  const actual = Buffer.from(signature, 'base64url')
  if (actual.toString('base64url') !== signature) return null
  const expected = createHmac('sha256', secret).update(body).digest()
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  return payload
}

async function loadPublicPageCursorSecret(): Promise<string> {
  // Kept lazy so importing this service in isolated tests does not validate the process env.
  const { env } = await import('../config/env')
  const secret = env.JWT_SECRET || env.SUPABASE_JWT_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (secret.length < 32) {
    throw new Error('Public page cursor signing secret is not configured.')
  }
  return secret
}

const MAX_LOGO_CANDIDATES = 8

/**
 * Image URLs a page declares as its own logo or icon, best first: images named "logo", then the
 * touch icon, the social preview image and the favicon. Nothing is fetched here.
 */
export function extractLogoCandidates(html: string, baseUrl: string): string[] {
  const attr = (tag: string, name: string): string | null => {
    const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag)
    return match ? decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '').trim() : null
  }
  const ranked: Array<{ rank: number; value: string }> = []
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0]
    if (!/logo/i.test(tag)) continue
    const src = attr(tag, 'src') || attr(tag, 'data-src')
    if (src) ranked.push({ rank: 0, value: src })
  }
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0]
    const rel = (attr(tag, 'rel') || '').toLowerCase()
    const href = attr(tag, 'href')
    if (!href || !rel.includes('icon')) continue
    ranked.push({ rank: rel.includes('apple-touch-icon') ? 1 : 3, value: href })
  }
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0]
    const key = (attr(tag, 'property') || attr(tag, 'name') || '').toLowerCase()
    const content = attr(tag, 'content')
    if (!content) continue
    if (key === 'og:logo') ranked.push({ rank: 0, value: content })
    else if (key === 'og:image' || key === 'twitter:image') ranked.push({ rank: 2, value: content })
  }
  const urls: string[] = []
  for (const candidate of ranked.sort((a, b) => a.rank - b.rank)) {
    if (urls.length >= MAX_LOGO_CANDIDATES) break
    if (candidate.value.startsWith('data:')) continue
    try {
      const url = new URL(candidate.value, baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
      if (!urls.includes(url.toString())) urls.push(url.toString())
    } catch {
      // Ignore malformed image references.
    }
  }
  return urls
}

function extractLinks(html: string, baseUrl: string): WebPageReadLink[] {
  const links: WebPageReadLink[] = []
  const seen = new Set<string>()
  const anchorPattern = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorPattern.exec(html)) && links.length < 50) {
    try {
      const url = new URL(match[1], baseUrl).toString()
      if (!url.startsWith('http://') && !url.startsWith('https://')) continue
      if (seen.has(url)) continue
      const text = normalizeWhitespace(stripHtmlToText(match[2] || '')).slice(0, 180)
      seen.add(url)
      links.push({ text, url })
    } catch {
      // Ignore malformed page links.
    }
  }
  return links
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return (
    BLOCKED_HOSTS.has(host) ||
    host === new URL(getPublicAppUrl()).hostname ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.hosted-sara.example')
  )
}

function isBlockedIPv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number(part))
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true
  }
  const [a, b] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

function isBlockedIPv6(address: string): boolean {
  const lower = address.toLowerCase()
  if (lower.startsWith('::ffff:')) {
    return isBlockedIPv4(lower.slice('::ffff:'.length))
  }
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80:') ||
    lower.startsWith('ff') ||
    lower.startsWith('2001:db8:') ||
    lower.startsWith('2001:db8::')
  )
}

function isBlockedIp(address: string): boolean {
  const type = net.isIP(address)
  if (type === 4) return isBlockedIPv4(address)
  if (type === 6) return isBlockedIPv6(address)
  return true
}

function isHtmlContentType(contentType: string | null): boolean {
  const normalized = (contentType || '').toLowerCase()
  return (
    normalized.includes('text/html') ||
    normalized.includes('application/xhtml+xml') ||
    normalized.includes('text/plain')
  )
}

async function readBoundedResponseText(response: Response): Promise<{
  text: string
  bytes: number
  truncated: boolean
}> {
  const contentLength = Number(response.headers.get('content-length') || '0')
  if (contentLength > MAX_RESPONSE_BYTES) {
    return { text: '', bytes: contentLength, truncated: true }
  }

  const body = response.body as unknown as {
    getReader?: () => {
      read: () => Promise<{ done: boolean; value?: Uint8Array }>
      cancel?: () => Promise<void>
    }
  } | null
  const reader = body?.getReader?.()
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > MAX_RESPONSE_BYTES) {
      return {
        text: buffer.subarray(0, MAX_RESPONSE_BYTES).toString('utf8'),
        bytes: buffer.length,
        truncated: true,
      }
    }
    return { text: buffer.toString('utf8'), bytes: buffer.length, truncated: false }
  }

  const chunks: Buffer[] = []
  let total = 0
  let truncated = false
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      const remaining = Math.max(0, MAX_RESPONSE_BYTES - (total - value.byteLength))
      if (remaining > 0) {
        chunks.push(Buffer.from(value.subarray(0, remaining)))
      }
      truncated = true
      await reader.cancel?.().catch(() => undefined)
      break
    }
    chunks.push(Buffer.from(value))
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes: total, truncated }
}

type BoundedBytesResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: 'too_large'; observedBytes: number }
  | { ok: false; reason: 'unsupported_stream' }

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number
): Promise<BoundedBytesResult> {
  const contentLength = Number(response.headers.get('content-length') || '0')
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    return { ok: false, reason: 'too_large', observedBytes: contentLength }
  }

  const body = response.body as unknown as {
    getReader?: () => {
      read: () => Promise<{ done: boolean; value?: Uint8Array }>
      cancel?: () => Promise<void>
    }
  } | null
  const reader = body?.getReader?.()
  if (!reader) {
    return body === null
      ? { ok: true, bytes: Buffer.alloc(0) }
      : { ok: false, reason: 'unsupported_stream' }
  }

  const chunks: Buffer[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel?.().catch(() => undefined)
      return { ok: false, reason: 'too_large', observedBytes: total }
    }
    chunks.push(Buffer.from(value))
  }
  return { ok: true, bytes: Buffer.concat(chunks, total) }
}

function normalizeSvgSecurityText(svg: string): string {
  return svg
    .replace(/\\\r?\n/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(
      /\\([0-9a-f]{1,6})\s?|\\([^\r\n0-9a-f])/gi,
      (_match, hex: string | undefined, escaped: string | undefined) => {
        if (hex) {
          const codePoint = Number.parseInt(hex, 16)
          return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\uFFFD'
        }
        return escaped ?? ''
      }
    )
    .replace(
      /&#(?:x([0-9a-f]+)|(\d+));/gi,
      (_match, hex: string | undefined, decimal: string | undefined) => {
        const codePoint = Number.parseInt(hex ?? decimal ?? '0', hex ? 16 : 10)
        return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\uFFFD'
      }
    )
    .replace(/&(amp|quot|apos|lt|gt);/gi, (_match, name: string) => {
      const entities: Record<string, string> = {
        amp: '&',
        quot: '"',
        apos: "'",
        lt: '<',
        gt: '>',
      }
      return entities[name.toLowerCase()] ?? _match
    })
}

function hasSafeSvgDocument(bytes: Buffer): boolean {
  let svg: string
  try {
    svg = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return false
  }

  if (
    /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(svg) ||
    /<\?(?!xml(?:\s|\?>))[\s\S]*?\?>/i.test(svg)
  ) {
    return false
  }

  const declaration = svg.replace(/^\uFEFF/, '').trimStart().match(/^<\?xml\b([^?]*)\?>/i)
  const encoding = declaration?.[1]?.match(/\bencoding\s*=\s*(['"])([^'"]+)\1/i)?.[2]
  if (encoding && !/^utf-?8$/i.test(encoding)) return false

  let validation: ReturnType<typeof XMLValidator.validate>
  try {
    validation = XMLValidator.validate(svg)
  } catch {
    return false
  }
  if (validation !== true) return false

  const rootDocument = svg
    .replace(/^\uFEFF/, '')
    .trimStart()
    .replace(/^<\?xml(?:\s[^?]*)?\?>\s*/i, '')
    .replace(/^(?:<!--[\s\S]*?-->\s*)+/, '')
  if (!/^<svg(?:\s|>)/i.test(rootDocument)) return false

  const normalized = normalizeSvgSecurityText(svg)
  if (
    /<\s*(?:[a-z_][\w.-]*:)?(?:script|foreignObject|animate|animateMotion|animateTransform|set)\b/i.test(normalized) ||
    /\bon[a-z][\w.:-]*\s*=/i.test(normalized) ||
    /\b(?!xlink:|svg:)[a-z_][\w.-]*:href\s*=/i.test(normalized) ||
    /\bxml:base\s*=/i.test(normalized) ||
    /javascript\s*:/i.test(normalized) ||
    findExternalSvgReferences(normalized).length > 0
  ) {
    return false
  }

  return true
}

function normalizeImageContentType(value: string | null): WebBinaryImageMime | null {
  const mime = (value || '').split(';', 1)[0]?.trim().toLowerCase()
  if (mime === 'image/jpg') return 'image/jpeg'
  if (mime === 'image/vnd.microsoft.icon') return 'image/x-icon'
  if (
    mime === 'image/png' ||
    mime === 'image/jpeg' ||
    mime === 'image/gif' ||
    mime === 'image/webp' ||
    mime === 'image/avif' ||
    mime === 'image/x-icon' ||
    mime === 'image/svg+xml'
  ) {
    return mime
  }
  return null
}

function detectRasterImageMime(bytes: Buffer): WebBinaryImageMime | null {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      bytes.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  if (
    bytes.length >= 16 &&
    bytes.subarray(4, 8).toString('ascii') === 'ftyp' &&
    /(?:avif|avis)/.test(bytes.subarray(8, Math.min(bytes.length, 32)).toString('ascii'))
  ) {
    return 'image/avif'
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0x00 &&
    (bytes[4] !== 0x00 || bytes[5] !== 0x00)
  ) {
    return 'image/x-icon'
  }
  return null
}

export class WebPageReadService {
  private readonly fetchImpl: FetchLike
  private readonly dnsLookup: DnsLookup
  private readonly browserRead?: BrowserRead
  private readonly now: () => Date
  private readonly cursorSecret: CursorSecretProvider

  constructor(options: WebPageReadServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.dnsLookup =
      options.dnsLookup ??
      ((hostname) =>
        dns.lookup(hostname, {
          all: true,
          verbatim: true,
        }))
    this.browserRead = options.browserRead
    this.now = options.now ?? (() => new Date())
    this.cursorSecret = options.cursorSecret ?? loadPublicPageCursorSecret
  }

  async read(input: WebPageReadInput, context?: WebPageReadContext): Promise<WebPageReadResult> {
    const maxChars = clampInt(input.max_chars, DEFAULT_MAX_CHARS, 500, MAX_CHARS)
    const renderMode = input.render_mode ?? 'auto'
    const includeLinks = input.include_links === true
    const safety = await this.assertPublicHttpUrl(input.url)
    if (!safety.ok) return safety.error
    const fragment = safety.url.hash.match(/^#section-(\d+(?:\.\d+)*\.?)$/i)?.[1]
    const section = input.section?.trim() || fragment
    if ((input.section !== undefined && !input.section.trim()) ||
        (input.section_occurrence !== undefined &&
          (!section || !Number.isSafeInteger(input.section_occurrence) || input.section_occurrence < 1))) {
      return this.error(input.url, null, 'SECTION_NOT_FOUND',
        'section must name a heading; section_occurrence requires a section and a positive occurrence number.')
    }
    const selection = section ? { requested: section, occurrence: input.section_occurrence } : undefined

    const purpose = input.purpose?.trim() || null
    const binding = context
      ? publicPageCursorBinding({
          context,
          url: safety.url.toString(),
          purpose,
          maxChars,
          includeLinks,
          renderMode,
          section: selection,
        })
      : null
    return this.readAndPage({ url: input.url, cursor: input.cursor, binding, maxChars, section: selection }, async () => {
      let extracted: WebPageReadResult
      if (renderMode === 'force') {
        extracted = await this.readWithBrowserOrError(safety.url, MAX_RESPONSE_BYTES, includeLinks, Boolean(section))
      } else {
        const fetched = await this.readWithFetch(
          safety.url,
          MAX_RESPONSE_BYTES,
          includeLinks,
          input.include_logo_candidates === true,
          Boolean(section)
        )
        if (renderMode === 'never') {
          extracted = fetched
        } else if (fetched.status === 'ok' && fetched.text.length >= MIN_USEFUL_TEXT_CHARS) {
          extracted = fetched
        } else if (
          fetched.status === 'error' &&
          (fetched.error_code === 'UNSUPPORTED_CONTENT' || fetched.error_code === 'URL_BLOCKED')
        ) {
          extracted = fetched
        } else {
          const rendered = await this.readWithBrowser(safety.url, MAX_RESPONSE_BYTES, includeLinks, Boolean(section))
          if (rendered.status === 'ok') {
            extracted =
              fetched.status === 'ok' && fetched.logo_candidates
                ? { ...rendered, logo_candidates: fetched.logo_candidates }
                : rendered
          } else if (fetched.status === 'ok') {
            extracted = {
              ...fetched,
              warnings: [
                ...fetched.warnings,
                'weak_extraction',
                `browser_fallback_failed:${rendered.message}`,
              ],
            }
          } else {
            extracted = rendered
          }
        }
      }
      return extracted
    })
  }

  /** Page an already-authorized browser capture. The trusted loader retains runner egress policy. */
  async pageBrowserCapture(
    input: WebPageBrowserCaptureInput,
    context: WebPageReadContext,
    load: () => Promise<WebPageReadResult>
  ): Promise<PagedWebPageReadResult> {
    let url: string
    try { url = new URL(input.url).toString() }
    catch { return this.error(input.url, null, 'URL_BLOCKED', 'Invalid URL') }
    const fragment = new URL(url).hash.match(/^#section-(\d+(?:\.\d+)*\.?)$/i)?.[1]
    const section = input.section?.trim() || fragment
    if (input.section_occurrence !== undefined &&
      (!section || !Number.isSafeInteger(input.section_occurrence) || input.section_occurrence < 1)) {
      return this.error(input.url, null, 'SECTION_NOT_FOUND',
        'section_occurrence requires a section and a positive occurrence number.')
    }
    const maxChars = clampInt(input.max_chars, WEB_BROWSER_PAGE_DEFAULT_CHARS, 500, WEB_BROWSER_PAGE_MAX_CHARS)
    const binding = publicPageCursorBinding({
      context, url, purpose: null, maxChars, includeLinks: input.include_links === true,
      renderMode: 'force',
      browserCapture: { operation: input.operation ?? 'extract', fullPage: input.full_page !== false,
        section, sectionOccurrence: input.section_occurrence },
    })
    return this.readAndPage({ url: input.url, cursor: input.cursor, binding, maxChars,
      section: section ? { requested: section, occurrence: input.section_occurrence } : undefined }, load)
  }

  private async readAndPage(
    input: { url: string; cursor?: string; binding: string | null; maxChars: number;
      section?: { requested: string; occurrence?: number } },
    load: () => Promise<WebPageReadResult>
  ): Promise<PagedWebPageReadResult> {
    let cursor: PublicPageCursorPayload | null = null
    let cursorSecret: string | null = null
    if (input.cursor) {
      if (!input.binding) {
        return this.invalidCursor(input.url, null, 'A public page cursor requires caller identity.')
      }
      try {
        cursorSecret = await this.cursorSigningSecret()
        cursor = verifyPublicPageCursor(input.cursor, cursorSecret)
      } catch {
        cursor = null
      }
      if (!cursor) {
        return this.invalidCursor(
          input.url,
          null,
          'The public page cursor is invalid. Use the exact cursor returned by the previous read.'
        )
      }
      if (cursor.b !== input.binding) {
        return this.invalidCursor(
          input.url,
          null,
          'The public page cursor was issued for a different caller or read. Repeat the URL and options unchanged.'
        )
      }
    }

    const extracted = await load()
    if (extracted.status === 'error') return extracted
    return this.pageExtractedResult({
      result: extracted, cursor, cursorSecret, binding: input.binding, maxChars: input.maxChars,
      section: input.section,
    })
  }

  /**
   * Fetches a small public raster image for a tenant/user-bound caller. This deliberately does not
   * share the text reader's permissive content handling: every redirect is re-authorized, the
   * response is bounded while streaming, and both the declared and byte-sniffed MIME must agree.
   */
  async readBinaryImage(
    input: WebBinaryImageReadInput,
    context: WebBinaryImageReadContext
  ): Promise<WebBinaryImageReadResult> {
    if (!context?.tenantId?.trim() || !context?.userId?.trim()) {
      return this.binaryImageError(
        input.url,
        null,
        'INVALID_CONTEXT',
        'Binary image reads require tenant and user identity.'
      )
    }

    const requestedMax =
      typeof input.max_bytes === 'number' && Number.isFinite(input.max_bytes)
        ? Math.trunc(input.max_bytes)
        : WEB_BINARY_IMAGE_MAX_BYTES
    const maxBytes = Math.max(1, Math.min(WEB_BINARY_IMAGE_MAX_BYTES, requestedMax))
    const safety = await this.assertPublicHttpUrl(input.url)
    if (!safety.ok) {
      return this.binaryImageError(
        input.url,
        safety.error.final_url,
        safety.error.error_code === 'URL_BLOCKED' ? 'URL_BLOCKED' : 'FETCH_FAILED',
        safety.error.message,
        safety.error.retryable
      )
    }

    let currentUrl = safety.url
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      try {
        const response = await this.fetchImpl(currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Accept:
              'image/avif,image/webp,image/png,image/jpeg,image/gif,image/x-icon,image/svg+xml;q=0.9,*/*;q=0.1',
            'User-Agent': 'SARA-WebReader/1.0 (+https://github.com/SARA-official/sara)',
          },
          signal: controller.signal,
        })

        if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
          await response.body?.cancel().catch(() => undefined)
          if (redirects === MAX_REDIRECTS) {
            return this.binaryImageError(
              input.url,
              currentUrl.toString(),
              'FETCH_FAILED',
              'Too many redirects'
            )
          }
          const nextUrl = new URL(response.headers.get('location') || '', currentUrl)
          const redirectSafety = await this.assertPublicHttpUrl(nextUrl.toString())
          if (!redirectSafety.ok) {
            return this.binaryImageError(
              input.url,
              currentUrl.toString(),
              'URL_BLOCKED',
              redirectSafety.error.message
            )
          }
          currentUrl = redirectSafety.url
          continue
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          return this.binaryImageError(
            input.url,
            currentUrl.toString(),
            'FETCH_FAILED',
            `HTTP ${response.status} ${response.statusText}`.trim()
          )
        }

        const declaredMime = normalizeImageContentType(response.headers.get('content-type'))
        if (!declaredMime) {
          await response.body?.cancel().catch(() => undefined)
          return this.binaryImageError(
            input.url,
            currentUrl.toString(),
            'UNSUPPORTED_CONTENT',
            `Unsupported image content type: ${response.headers.get('content-type') || 'unknown'}`
          )
        }

        const body = await readBoundedResponseBytes(response, maxBytes)
        if (!body.ok) {
          if (body.reason === 'unsupported_stream') {
            return this.binaryImageError(
              input.url,
              currentUrl.toString(),
              'FETCH_FAILED',
              'Image response does not support bounded streaming.'
            )
          }
          return this.binaryImageError(
            input.url,
            currentUrl.toString(),
            'RESPONSE_TOO_LARGE',
            `Image exceeds the ${maxBytes} byte limit.`
          )
        }
        if (body.bytes.length === 0) {
          return this.binaryImageError(
            input.url,
            currentUrl.toString(),
            'EMPTY_RESPONSE',
            'Image response body is empty.'
          )
        }

        const detectedMime =
          declaredMime === 'image/svg+xml'
            ? hasSafeSvgDocument(body.bytes)
              ? 'image/svg+xml'
              : null
            : detectRasterImageMime(body.bytes)
        if (!detectedMime) {
          return this.binaryImageError(
            input.url,
            currentUrl.toString(),
            'UNSUPPORTED_CONTENT',
            'Image bytes are not a supported, self-contained raster or SVG format.'
          )
        }
        if (detectedMime !== declaredMime) {
          return this.binaryImageError(
            input.url,
            currentUrl.toString(),
            'UNSUPPORTED_CONTENT',
            `Image content type mismatch: declared ${declaredMime}, detected ${detectedMime}.`
          )
        }

        return {
          status: 'ok',
          url: input.url,
          final_url: currentUrl.toString(),
          content_type: detectedMime,
          bytes: body.bytes,
          metadata: {
            fetched_at: this.now().toISOString(),
            content_length_bytes: body.bytes.length,
            caller: {
              tenant_id: context.tenantId.trim(),
              user_id: context.userId.trim(),
            },
          },
        }
      } catch (error) {
        return this.binaryImageError(
          input.url,
          currentUrl.toString(),
          'FETCH_FAILED',
          error instanceof Error ? error.message : 'fetch_failed',
          true
        )
      } finally {
        clearTimeout(timeoutId)
      }
    }

    return this.binaryImageError(
      input.url,
      currentUrl.toString(),
      'FETCH_FAILED',
      'Too many redirects'
    )
  }

  private async pageExtractedResult(input: {
    result: WebPageReadSuccess
    cursor: PublicPageCursorPayload | null
    cursorSecret: string | null
    binding: string | null
    maxChars: number
    section?: { requested: string; occurrence?: number }
  }): Promise<PagedWebPageReadResult> {
    const generation = publicPageGenerationDigest(input.result)
    if (input.cursor && input.cursor.g !== generation) {
      return this.invalidCursor(
        input.result.url,
        input.result.final_url,
        'The public page changed since this cursor was issued. Restart without the cursor.'
      )
    }

    const characters = Array.from(input.result.text)
    let section: WebPageSectionSelection | undefined
    if (input.section) {
      const normalized = normalizeWhitespace(input.section.requested).toLowerCase()
      const numeric = /^\d+(?:\.\d+)*\.?$/.test(normalized)
      const requested = numeric ? normalized.replace(/\.$/, '') : normalized
      const matches: WebPageSectionSelection['matches'] = []
      let fromChar = 1
      for (const line of input.result.text.split('\n')) {
        const heading = normalizeWhitespace(line).replace(/^#{1,6}\s+/, '').replace(/\s*[¶#]\s*$/, '')
        const number = heading.match(/^(\d+(?:\.\d+)*)(?:\.(?=\s|$))?(?=\s|$)/)?.[1]
        const title = heading.replace(/^\d+(?:\.\d+)*\.?(?:\s+|$)/, '')
        if ((numeric && number === requested) || (!numeric &&
          [heading, title].some(value => value.toLowerCase() === requested))) {
          matches.push({ occurrence: matches.length + 1, from_char: fromChar, heading })
        }
        fromChar += Array.from(line).length + 1
      }
      const occurrence = input.section.occurrence ?? matches.length
      if (!matches[occurrence - 1]) {
        return this.error(input.result.url, input.result.final_url, 'SECTION_NOT_FOUND',
          `Section ${JSON.stringify(input.section.requested)}${input.section.occurrence === undefined
            ? '' : ` occurrence ${input.section.occurrence}`} was not found. No page prefix was substituted.`)
      }
      section = { requested: input.section.requested, selected_occurrence: occurrence, matches }
    }
    const offset = input.cursor?.o ?? (section ? section.matches[section.selected_occurrence - 1]!.from_char - 1 : 0)
    if (input.cursor && offset >= characters.length) {
      return this.invalidCursor(
        input.result.url,
        input.result.final_url,
        'The public page cursor no longer identifies unread text. Restart without the cursor.'
      )
    }
    const end = Math.min(offset + input.maxChars, characters.length)
    const hasMore = end < characters.length
    const upstreamTruncated =
      input.result.warnings.includes('response_truncated') ||
      input.result.warnings.includes('text_truncated')
    const warnings = [...input.result.warnings]
    if (input.cursor && !warnings.includes('text_continuation')) {
      warnings.push('text_continuation')
    }
    if (hasMore && !warnings.includes('text_truncated')) {
      warnings.push('text_truncated')
    }
    if ((input.cursor || section || hasMore) && characters.length > 0) {
      warnings.push(`text_range:${offset + 1}-${end}-of-${characters.length}`)
    }

    let nextCursor: string | null = null
    if (hasMore && !upstreamTruncated && input.binding) {
      try {
        const secret = input.cursorSecret ?? (await this.cursorSigningSecret())
        nextCursor = encodePublicPageCursor(
          {
            v: PUBLIC_PAGE_CURSOR_VERSION,
            s: PUBLIC_PAGE_CURSOR_SHAPE,
            b: input.binding,
            g: generation,
            o: end,
          },
          secret
        )
      } catch {
        // Truncation remains visible. No token is safer than an unverifiable token.
      }
    }

    const text = characters.slice(offset, end).join('')
    const pagedResult: WebPageReadSuccess & { coverage: WebPageTextCoverage; section?: WebPageSectionSelection } = {
      ...input.result,
      text,
      ...(section ? { section } : {}),
      coverage: {
        content: 'page_text', unit: 'unicode_code_points',
        from_char: characters.length ? offset + 1 : 0, to_char: end,
        total_chars: characters.length, total_chars_is_complete: !upstreamTruncated,
        has_more: hasMore || upstreamTruncated,
        complete: offset === 0 && !hasMore && !upstreamTruncated,
        upstream_truncated: upstreamTruncated, continuation_available: nextCursor !== null,
      },
      metadata: {
        ...input.result.metadata,
        text_length_chars: Array.from(text).length,
      },
      warnings,
    }
    delete pagedResult.cursor
    if (nextCursor) pagedResult.cursor = nextCursor
    return pagedResult
  }

  private async readWithFetch(
    url: URL,
    maxChars: number,
    includeLinks: boolean,
    includeLogoCandidates = false,
    preserveLineBreaks = false
  ): Promise<WebPageReadResult> {
    const warnings: string[] = []
    let currentUrl = url
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      try {
        const response = await this.fetchImpl(currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
            'User-Agent': 'SARA-WebReader/1.0 (+https://github.com/SARA-official/sara)',
          },
          signal: controller.signal,
        })
        clearTimeout(timeoutId)

        if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
          if (redirects === MAX_REDIRECTS) {
            return this.error(
              url.toString(),
              currentUrl.toString(),
              'FETCH_FAILED',
              'Too many redirects'
            )
          }
          const nextUrl = new URL(response.headers.get('location') || '', currentUrl)
          const safety = await this.assertPublicHttpUrl(nextUrl.toString())
          if (!safety.ok) return safety.error
          warnings.push(`redirected:${currentUrl.toString()}`)
          currentUrl = safety.url
          continue
        }

        if (!response.ok) {
          return this.error(
            url.toString(),
            currentUrl.toString(),
            'FETCH_FAILED',
            `HTTP ${response.status} ${response.statusText}`.trim()
          )
        }

        const contentType = response.headers.get('content-type')
        if (!isHtmlContentType(contentType)) {
          return this.error(
            url.toString(),
            currentUrl.toString(),
            'UNSUPPORTED_CONTENT',
            `Unsupported content type: ${contentType || 'unknown'}`
          )
        }

        const body = await readBoundedResponseText(response)
        if (body.truncated) warnings.push('response_truncated')
        if (!body.text) {
          return this.error(
            url.toString(),
            currentUrl.toString(),
            'EXTRACTION_FAILED',
            'Empty response body'
          )
        }

        const isHtml = (contentType || '').toLowerCase().includes('html')
        const rawText = isHtml ? stripHtmlToText(body.text, preserveLineBreaks) : normalizePageText(body.text, preserveLineBreaks)
        const truncated = truncateText(rawText, maxChars, preserveLineBreaks)
        if (truncated.truncated) warnings.push('text_truncated')

        return {
          status: 'ok',
          url: url.toString(),
          final_url: currentUrl.toString(),
          content_type: contentType,
          title: isHtml ? extractTitleFromHtml(body.text) : null,
          text: truncated.text,
          metadata: {
            fetched_at: this.now().toISOString(),
            content_length_bytes: body.bytes,
            text_length_chars: truncated.text.length,
            extraction_method: isHtml ? 'http_html' : 'http_text',
          },
          links: includeLinks && isHtml ? extractLinks(body.text, currentUrl.toString()) : [],
          warnings,
          ...(includeLogoCandidates && isHtml
            ? { logo_candidates: extractLogoCandidates(body.text, currentUrl.toString()) }
            : {}),
        }
      } catch (error) {
        clearTimeout(timeoutId)
        return this.error(
          url.toString(),
          currentUrl.toString(),
          'FETCH_FAILED',
          error instanceof Error ? error.message : 'fetch_failed',
          true
        )
      }
    }

    return this.error(url.toString(), currentUrl.toString(), 'FETCH_FAILED', 'Too many redirects')
  }

  private async readWithBrowserOrError(
    url: URL,
    maxChars: number,
    includeLinks: boolean,
    preserveLineBreaks = false
  ): Promise<WebPageReadResult> {
    return this.readWithBrowser(url, maxChars, includeLinks, preserveLineBreaks)
  }

  private async readWithBrowser(
    url: URL,
    maxChars: number,
    includeLinks: boolean,
    preserveLineBreaks = false
  ): Promise<WebPageReadResult> {
    try {
      const browserRead = this.browserRead ?? this.defaultBrowserRead.bind(this)
      return await browserRead(url.toString(), { maxChars, includeLinks,
        ...(preserveLineBreaks ? { preserveLineBreaks: true } : {}) })
    } catch (error) {
      return this.error(
        url.toString(),
        url.toString(),
        'EXTRACTION_FAILED',
        error instanceof Error ? error.message : 'browser_read_failed',
        true
      )
    }
  }

  /**
   * Browser fallback through SARA's out-of-process browser runner (sara.web.browse@1). Chromium no
   * longer runs inside Core: the runner's egress proxy enforces the private-network policy with
   * pinned-address dialing and re-checks every redirect hop, which the old in-Core route hook
   * could not (DNS rebinding, WebSockets).
   */
  private async defaultBrowserRead(
    url: string,
    options: { maxChars: number; includeLinks: boolean; preserveLineBreaks?: boolean }
  ): Promise<WebPageReadSuccess> {
    const response = await browserRunnerSupervisor.browse({
      url,
      operation: 'render',
      include_links: options.includeLinks,
      navigation_timeout_ms: BROWSER_TIMEOUT_MS,
      block_heavy_resources: true,
    })
    if (response.status === 'error') {
      throw new Error(response.message)
    }
    const truncated = truncateText(response.text, options.maxChars, options.preserveLineBreaks === true)
    const warnings: string[] = response.warnings.filter((warning) =>
      warning.startsWith('navigation_timeout')
    )
    for (const hop of response.redirect_chain) warnings.push(`redirected:${hop}`)
    if (truncated.truncated) warnings.push('text_truncated')
    return {
      status: 'ok',
      url,
      final_url: response.final_url,
      content_type: response.content_type,
      title: response.title ? response.title.slice(0, 300) : null,
      text: truncated.text,
      metadata: {
        fetched_at: this.now().toISOString(),
        content_length_bytes: Buffer.byteLength(response.text || '', 'utf8'),
        text_length_chars: truncated.text.length,
        extraction_method: 'browser_text',
      },
      links: response.links.slice(0, 50).map((link) => ({
        text: link.text.slice(0, 180),
        url: link.url,
      })),
      warnings,
    }
  }

  private async assertPublicHttpUrl(rawUrl: string): Promise<
    | { ok: true; url: URL }
    | {
        ok: false
        error: WebPageReadFailure
      }
  > {
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      return {
        ok: false,
        error: this.error(rawUrl, null, 'URL_BLOCKED', 'Invalid URL'),
      }
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return {
        ok: false,
        error: this.error(rawUrl, null, 'URL_BLOCKED', 'Only http and https URLs are allowed'),
      }
    }

    if (resolveConfiguredSaraChatLink(url)) {
      return {
        ok: false,
        error: this.error(rawUrl, null, 'URL_BLOCKED',
          'SARA chat links are read with workspace_read domain=chat, read_mode=transcript, record_ref=chat_thread:<uuid>. The Chat reader checks the authenticated tenant and conversation owner; this public Web reader does not fetch private chats.'),
      }
    }

    const hostname = url.hostname.toLowerCase()
    const hostnameIsIp = net.isIP(hostname) !== 0
    if (isBlockedHostname(hostname) || (hostnameIsIp && isBlockedIp(hostname))) {
      return {
        ok: false,
        error: this.error(rawUrl, null, 'URL_BLOCKED', 'URL host is blocked'),
      }
    }

    let addresses: Array<{ address: string; family: number }>
    try {
      addresses = await this.dnsLookup(hostname)
    } catch {
      return {
        ok: false,
        error: this.error(rawUrl, null, 'URL_BLOCKED', 'Unable to verify URL host'),
      }
    }

    if (!addresses.length || addresses.some((entry) => isBlockedIp(entry.address))) {
      return {
        ok: false,
        error: this.error(rawUrl, null, 'URL_BLOCKED', 'URL resolves to a blocked address'),
      }
    }

    return { ok: true, url }
  }

  private error(
    url: string,
    finalUrl: string | null,
    errorCode: WebPageReadErrorCode,
    message: string,
    retryable = false
  ): WebPageReadFailure {
    return {
      status: 'error',
      url,
      final_url: finalUrl,
      error_code: errorCode,
      message,
      retryable,
      warnings: [],
    }
  }

  private binaryImageError(
    url: string,
    finalUrl: string | null,
    errorCode: WebBinaryImageReadErrorCode,
    message: string,
    retryable = false
  ): WebBinaryImageReadFailure {
    return {
      status: 'error',
      url,
      final_url: finalUrl,
      error_code: errorCode,
      message,
      retryable,
    }
  }

  private invalidCursor(url: string, finalUrl: string | null, message: string): WebPageReadFailure {
    return this.error(url, finalUrl, 'INVALID_CURSOR', message)
  }

  private async cursorSigningSecret(): Promise<string> {
    const secret = await this.cursorSecret()
    if (secret.length < 32) {
      throw new Error('Public page cursor signing secret is not configured.')
    }
    return secret
  }
}

export const webPageReadService = new WebPageReadService()
