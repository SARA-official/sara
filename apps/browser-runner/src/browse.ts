import { chromium, type Browser, type BrowserType, type Page, type Response } from 'playwright-core'

import type { EgressPolicy } from './egress-policy'
import { startEgressProxy } from './egress-proxy'
import {
  BROWSER_RUNNER_PROTOCOL_VERSION,
  isBrowseOperation,
  type BrowseFailure,
  type BrowseLink,
  type BrowseRequest,
  type BrowseResponse,
} from './protocol'

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 SARA-Browser/1.0'
const DEFAULT_SETTLE_MS = 1_000
const MIN_READABLE_MAIN_CHARS = 400
const MAX_LINKS = 100

export interface BrowseDependencies {
  readonly chromium: BrowserType
  readonly policy: EgressPolicy
  readonly now?: () => Date
  /** Chromium's own sandbox. Off only when the runner is root (Chromium refuses it then). */
  readonly chromiumSandbox?: boolean
}

/**
 * Playwright's Chromium. In a release the bundled runner resolves `playwright-core` from Core's own
 * node_modules; from source, Core adds its node_modules to NODE_PATH when it spawns the runner, so
 * the runner needs no separate install of its own.
 */
export function loadChromium(): BrowserType {
  return chromium
}

export const defaultChromiumSandbox = (): boolean =>
  typeof process.getuid === 'function' ? process.getuid() !== 0 : true

const failure = (
  code: BrowseFailure['code'],
  message: string,
  extra: Partial<
    Pick<BrowseFailure, 'requested_url' | 'final_url' | 'retryable' | 'blocked_requests'>
  > = {}
): BrowseFailure => ({
  status: 'error',
  protocol_version: BROWSER_RUNNER_PROTOCOL_VERSION,
  code,
  message,
  requested_url: extra.requested_url ?? null,
  final_url: extra.final_url ?? null,
  retryable: extra.retryable ?? false,
  blocked_requests: extra.blocked_requests ?? [],
})

const positiveOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null

function redirectChainOf(response: Response | null): string[] {
  if (!response) return []
  const chain: string[] = []
  let request = response.request().redirectedFrom()
  while (request) {
    chain.unshift(request.url())
    request = request.redirectedFrom()
  }
  return chain
}

async function readableText(page: Page): Promise<string> {
  for (const selector of ['article', 'main', '[role="main"]']) {
    const text = await page
      .locator(selector)
      .first()
      .innerText({ timeout: 2_000 })
      .catch(() => '')
    if (text.trim().length >= MIN_READABLE_MAIN_CHARS) return text
  }
  return page
    .locator('body')
    .innerText({ timeout: 5_000 })
    .catch(() => '')
}

const normalizeText = (value: string): string =>
  value
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim()

export async function browse(
  request: BrowseRequest,
  deps: BrowseDependencies
): Promise<BrowseResponse> {
  const now = deps.now ?? (() => new Date())
  if (!request || typeof request.url !== 'string' || !isBrowseOperation(request.operation)) {
    return failure('INVALID_REQUEST', 'A url and a known operation are required.')
  }
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return failure('INVALID_REQUEST', 'The url is malformed.', { requested_url: request.url })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return failure('URL_BLOCKED', 'Only http and https URLs can be browsed.', {
      requested_url: request.url,
    })
  }
  if (url.username !== '' || url.password !== '') {
    return failure('URL_BLOCKED', 'URLs with embedded credentials are not browsed.', {
      requested_url: request.url,
    })
  }
  const initial = await deps.policy.decide(url.hostname)
  if (!initial.ok) {
    return failure(
      'URL_BLOCKED',
      `The URL host is not reachable from SARA's browser (${initial.reason}).`,
      {
        requested_url: url.toString(),
      }
    )
  }

  const proxy = await startEgressProxy(deps.policy)
  const sandbox = deps.chromiumSandbox ?? defaultChromiumSandbox()
  let browser: Browser | null = null
  const warnings: string[] = []
  try {
    browser = await deps.chromium.launch({
      headless: true,
      chromiumSandbox: sandbox,
      proxy: { server: proxy.server, username: proxy.username, password: proxy.password },
      args: [
        '--disable-dev-shm-usage',
        // WebRTC can open UDP sockets that never touch the HTTP proxy; forbid non-proxied UDP.
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--disable-quic',
        '--disable-background-networking',
        '--no-pings',
      ],
    })
    const context = await browser.newContext({
      acceptDownloads: false,
      serviceWorkers: 'block',
      userAgent: request.user_agent || DEFAULT_USER_AGENT,
      viewport: { width: 1280, height: 900 },
      javaScriptEnabled: true,
    })
    const navigationTimeout = positiveOrNull(request.navigation_timeout_ms)
    if (navigationTimeout !== null) context.setDefaultNavigationTimeout(navigationTimeout)
    const wantsVisual = request.operation === 'screenshot' || request.operation === 'pdf'
    if (request.block_heavy_resources && !wantsVisual) {
      await context.route('**/*', async (route) => {
        const type = route.request().resourceType()
        if (type === 'image' || type === 'media' || type === 'font') {
          await route.abort().catch(() => undefined)
          return
        }
        await route.fallback().catch(() => undefined)
      })
    }
    const page = await context.newPage()

    let response: Response | null = null
    try {
      response = await page.goto(url.toString(), { waitUntil: 'domcontentloaded' })
    } catch (error) {
      const message = error instanceof Error ? error.message.split('\n')[0]! : 'navigation_failed'
      const blocked = proxy.events.filter((event) => !event.allowed)
      if (blocked.length > 0) {
        return failure('URL_BLOCKED', 'Navigation was blocked by the SARA browser egress policy.', {
          requested_url: url.toString(),
          final_url: null,
          blocked_requests: blocked,
        })
      }
      if (!/timeout/i.test(message) || page.url() === 'about:blank') {
        return failure('NAVIGATION_FAILED', message, {
          requested_url: url.toString(),
          final_url: page.url() === 'about:blank' ? null : page.url(),
          retryable: true,
          blocked_requests: blocked,
        })
      }
      warnings.push('navigation_timeout_partial_content')
    }
    const settle =
      request.settle_ms === undefined || request.settle_ms === null
        ? DEFAULT_SETTLE_MS
        : Math.max(0, Math.trunc(request.settle_ms))
    if (settle > 0) await page.waitForTimeout(settle)

    const finalUrl = page.url()
    const finalHost = (() => {
      try {
        return new URL(finalUrl).hostname
      } catch {
        return ''
      }
    })()
    const finalDecision = await deps.policy.decide(finalHost)
    if (!finalDecision.ok) {
      return failure(
        'URL_BLOCKED',
        "The page redirected to an address SARA's browser may not reach.",
        {
          requested_url: url.toString(),
          final_url: finalUrl,
          blocked_requests: proxy.events.filter((event) => !event.allowed),
        }
      )
    }

    const title = (await page.title().catch(() => '')).slice(0, 500) || null
    const rawText = normalizeText(await readableText(page))
    const maxChars = positiveOrNull(request.max_text_chars)
    const textTruncated = maxChars !== null && rawText.length > maxChars
    const text = textTruncated ? rawText.slice(0, maxChars!) : rawText
    const accessibilitySnapshot =
      request.operation === 'extract'
        ? await page
            .locator('body')
            .ariaSnapshot({ timeout: 5_000 })
            .catch(() => {
              warnings.push('accessibility_snapshot_unavailable')
              return null
            })
        : null
    const links: BrowseLink[] = request.include_links
      ? (
          await page
            .locator('a[href]')
            .evaluateAll(
              (elements, max) =>
                elements.slice(0, max).map((element) => ({
                  text: String(element.textContent || '')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 200),
                  url: String((element as HTMLAnchorElement).href || ''),
                })),
              MAX_LINKS
            )
            .catch(() => [] as BrowseLink[])
        ).filter((link) => /^https?:/i.test(link.url))
      : []

    let screenshot: string | null = null
    let pdf: string | null = null
    if (request.operation === 'screenshot') {
      const bytes = await page.screenshot({
        type: 'png',
        fullPage: request.full_page !== false,
      })
      screenshot = bytes.toString('base64')
    }
    if (request.operation === 'pdf') {
      await page.emulateMedia({ media: 'screen' }).catch(() => undefined)
      const bytes = await page.pdf({ printBackground: true, format: 'A4' })
      pdf = bytes.toString('base64')
    }

    return {
      status: 'ok',
      protocol_version: BROWSER_RUNNER_PROTOCOL_VERSION,
      operation: request.operation,
      requested_url: url.toString(),
      final_url: finalUrl,
      redirect_chain: redirectChainOf(response),
      http_status: response?.status() ?? null,
      content_type: response?.headers()['content-type'] ?? null,
      title,
      text,
      text_length_chars: rawText.length,
      text_truncated: textTruncated,
      accessibility_snapshot: accessibilitySnapshot,
      links,
      screenshot_png_base64: screenshot,
      pdf_base64: pdf,
      fetched_at: now().toISOString(),
      blocked_requests: proxy.events.filter((event) => !event.allowed),
      warnings,
      chromium_sandbox: sandbox,
      browser_version: browser.version(),
    }
  } catch (error) {
    return failure(
      'RUNNER_FAILED',
      error instanceof Error ? error.message.split('\n')[0]! : 'browser_failed',
      {
        requested_url: url.toString(),
        retryable: true,
        blocked_requests: proxy.events.filter((event) => !event.allowed),
      }
    )
  } finally {
    if (browser) await browser.close().catch(() => undefined)
    await proxy.close().catch(() => undefined)
  }
}
