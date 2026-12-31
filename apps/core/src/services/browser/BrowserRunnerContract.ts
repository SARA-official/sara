/**
 * Core's copy of the browser-runner wire contract (apps/browser-runner/src/protocol.ts).
 *
 * Core does not take a package dependency on @sara/browser-runner: the runner is a separate
 * process that Core spawns by path, and apps/core/package.json is a sealed Demo pin. The runner's
 * `protocol_version` is checked on every response, so drift fails loudly instead of silently.
 */

export const BROWSER_RUNNER_PROTOCOL_VERSION = 1 as const
export const BROWSER_RUNNER_READY_LINE = 'sara-browser-runner:ready'

export const BROWSE_OPERATIONS = ['render', 'extract', 'screenshot', 'pdf'] as const
export type BrowseOperation = (typeof BROWSE_OPERATIONS)[number]

export interface BrowseRequest {
  readonly url: string
  readonly operation: BrowseOperation
  readonly include_links?: boolean
  readonly user_agent?: string | null
  readonly navigation_timeout_ms?: number | null
  readonly settle_ms?: number | null
  readonly max_text_chars?: number | null
  readonly full_page?: boolean
  readonly block_heavy_resources?: boolean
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
  readonly links: ReadonlyArray<{ readonly text: string; readonly url: string }>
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
  | 'RUNNER_UNAVAILABLE'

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
