/**
 * Wire contract between Core and the browser runner (unix socket, bearer service token).
 *
 * Core owns tenancy, persistence and the model-facing result; the runner owns only Chromium and
 * the egress proxy. Nothing tenant-specific and no credential other than the runner's own service
 * token ever crosses into the runner.
 */

export const BROWSER_RUNNER_PROTOCOL_VERSION = 1 as const
export const BROWSER_RUNNER_READY_LINE = 'sara-browser-runner:ready'

export const BROWSE_OPERATIONS = ['render', 'extract', 'screenshot', 'pdf'] as const
export type BrowseOperation = (typeof BROWSE_OPERATIONS)[number]

export interface BrowseRequest {
  readonly url: string
  readonly operation: BrowseOperation
  readonly include_links?: boolean
  /** Internal callers only (e.g. the LinkedIn research path); never model-supplied. */
  readonly user_agent?: string | null
  /** Unset = Playwright's own default. A settings value, never a SARA-imposed cap. */
  readonly navigation_timeout_ms?: number | null
  /** Settle time after DOMContentLoaded for client-rendered pages. */
  readonly settle_ms?: number | null
  /** Unset = no text truncation in the runner. */
  readonly max_text_chars?: number | null
  readonly full_page?: boolean
  /** Skip images/media/fonts (faster text reads). Screenshots and PDFs always load them. */
  readonly block_heavy_resources?: boolean
}

export interface BrowseLink {
  readonly text: string
  readonly url: string
}

export interface BrowseEgressEvent {
  readonly kind: 'connect' | 'http' | 'upgrade'
  readonly target: string
  readonly allowed: boolean
  readonly reason?: string
}

export interface BrowseSuccess {
  readonly status: 'ok'
  readonly protocol_version: typeof BROWSER_RUNNER_PROTOCOL_VERSION
  readonly operation: BrowseOperation
  readonly requested_url: string
  readonly final_url: string
  readonly redirect_chain: readonly string[]
  readonly http_status: number | null
  readonly content_type: string | null
  readonly title: string | null
  readonly text: string
  readonly text_length_chars: number
  readonly text_truncated: boolean
  readonly accessibility_snapshot: string | null
  readonly links: readonly BrowseLink[]
  readonly screenshot_png_base64: string | null
  readonly pdf_base64: string | null
  readonly fetched_at: string
  readonly blocked_requests: readonly BrowseEgressEvent[]
  readonly warnings: readonly string[]
  readonly chromium_sandbox: boolean
  readonly browser_version: string | null
}

export type BrowseErrorCode =
  | 'INVALID_REQUEST'
  | 'URL_BLOCKED'
  | 'NAVIGATION_FAILED'
  | 'RUNNER_FAILED'
  | 'UNAUTHORIZED'

export interface BrowseFailure {
  readonly status: 'error'
  readonly protocol_version: typeof BROWSER_RUNNER_PROTOCOL_VERSION
  readonly code: BrowseErrorCode
  readonly message: string
  readonly requested_url: string | null
  readonly final_url: string | null
  readonly retryable: boolean
  readonly blocked_requests: readonly BrowseEgressEvent[]
}

export type BrowseResponse = BrowseSuccess | BrowseFailure

export const isBrowseOperation = (value: unknown): value is BrowseOperation =>
  typeof value === 'string' && (BROWSE_OPERATIONS as readonly string[]).includes(value)
