import type { WorkItemStoragePort } from '../../work-items/src/store.js'
import {
  readStoredDecision,
  upsertStoredDecision,
  type DecisionInput,
  type DecisionUpsertOutcome,
} from '../../decisions/src/store.js'

/**
 * PLG-L04 (dev-control 0.6.0): an inbound customer email that names a configured website is
 * checked, and the result is asked as a decision on Settings -> Entscheidungen.
 *
 * Core hands over only the email message id, when it was received and the URLs it found in the
 * message (never sender, subject or body). This module decides, for EVERY one of those URLs, either
 * how the site answered or why it was not checked -- nothing is dropped silently (project rule 1):
 *
 * - the host is not in the installation's `sites` setting (nor a subdomain of an entry) -> not
 *   checked (D1);
 * - the host is an IP literal, the URL is not http(s), or it does not parse -> not checked;
 * - more than `SITE_CHECK_MAX_CHECKS` checkable URLs -> the rest are not checked, "over limit";
 * - the network port refuses the request (E2: Core only lets listed hosts out) -> "refused by
 *   policy" with the port's code.
 *
 * A checkable URL is fetched as `GET https://<host><path>`: query and fragment are dropped (they
 * can carry customer tokens) and an `http:` link is checked over https, the only scheme Core lets a
 * plugin reach. Only status, redirect target and duration are kept -- the body never is.
 *
 * A message whose URLs name no configured site is not a website report: no decision is written,
 * and the handler's result still lists every URL with its reason.
 */

export const SITE_REPORT_EVENT_TYPE = 'core.email_message.received.v1'
export const SITE_CHECK_MAX_CHECKS = 5
export const SITE_CHECK_TIMEOUT_MS = 10_000
export const SITE_CHECK_MAX_RESPONSE_BYTES = 64 * 1024
/** `DecisionInput.question` is bounded to 4000 characters by the decision store. */
const QUESTION_LIMIT = 4000
const SHOWN_URL_LIMIT = 160
export const SITE_REPORT_DECISION_PREFIX = 'site-report:'

export const SITE_REPORT_OPTIONS = [
  { id: 'fix', label: 'Behebung einplanen' },
  { id: 'no-problem', label: 'Kein Problem' },
  { id: 'escalate', label: 'Eskalieren' },
] as const

export interface SiteReport {
  readonly emailMessageId: string
  readonly receivedAt: string | null
  readonly urls: readonly string[]
  /** URLs Core found but did not transmit (its own per-message limit). */
  readonly urlsOmitted: number
}

export type NotCheckedReason =
  | 'invalid_url'
  | 'not_http'
  | 'ip_literal'
  | 'not_a_configured_site'
  | 'over_limit'
  | 'refused_by_policy'

export type UrlOutcome =
  | {
      readonly url: string
      readonly state: 'checked'
      readonly host: string
      readonly target: string
      readonly status: number
      /** The redirect target when the site answered 3xx with a Location; else null. */
      readonly redirectTo: string | null
      readonly durationMs: number
    }
  | {
      readonly url: string
      readonly state: 'failed'
      readonly host: string
      readonly target: string
      readonly code: string
      readonly durationMs: number
    }
  | {
      readonly url: string
      readonly state: 'not_checked'
      readonly host: string | null
      readonly reason: NotCheckedReason
      readonly code?: string
    }

export interface FetchedResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, readonly string[]>>
}

/** `network.fetch.v1` GET, as the check needs it. Throws an error carrying `code` on refusal. */
export type SiteFetchPort = (target: string) => Promise<FetchedResponse>

export interface SiteCheckResult {
  readonly emailMessageId: string
  readonly hosts: readonly string[]
  readonly outcomes: readonly UrlOutcome[]
  readonly urlsOmitted: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The `core_event` trigger input (`CoreEventTriggerInputV1`) for this event type, or null. */
export const parseSiteReportInput = (input: unknown): SiteReport | null => {
  if (!isRecord(input) || !isRecord(input.event)) return null
  const { event } = input
  if (event.type !== SITE_REPORT_EVENT_TYPE || !isRecord(event.data)) return null
  const data = event.data
  const id = data.email_message_id
  if (typeof id !== 'string' || id.length === 0 || id.length > 100) return null
  const receivedAt = data.received_at ?? null
  if (receivedAt !== null && typeof receivedAt !== 'string') return null
  if (!Array.isArray(data.urls) || !data.urls.every((url) => typeof url === 'string')) return null
  const omitted = data.urls_omitted ?? 0
  if (typeof omitted !== 'number' || !Number.isSafeInteger(omitted) || omitted < 0) return null
  return {
    emailMessageId: id,
    receivedAt,
    urls: data.urls as string[],
    urlsOmitted: omitted,
  }
}

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u

/** The `sites` setting as lowercase hostnames; entries that are not hostnames are ignored. */
export const parseSites = (settings: unknown): readonly string[] => {
  if (!isRecord(settings) || !Array.isArray(settings.sites)) return []
  return [
    ...new Set(
      settings.sites
        .filter((site): site is string => typeof site === 'string')
        .map((site) => site.trim().toLowerCase().replace(/\.$/u, ''))
        .filter((site) => HOSTNAME.test(site))
    ),
  ]
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u

/** A host is a configured site when it equals one or is a subdomain of one (as Core's egress). */
const isConfigured = (host: string, sites: readonly string[]): boolean =>
  sites.some((site) => host === site || host.endsWith(`.${site}`))

type Planned =
  | { readonly url: string; readonly kind: 'check'; readonly host: string; readonly target: string }
  | Extract<UrlOutcome, { state: 'not_checked' }>

const plan = (url: string, sites: readonly string[]): Planned => {
  const text = /^[a-z][a-z0-9+.-]*:/iu.test(url) ? url : `https://${url}`
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return { url, state: 'not_checked', host: null, reason: 'invalid_url' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { url, state: 'not_checked', host: null, reason: 'not_http' }
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/u, '')
  if (host.startsWith('[') || IPV4.test(host)) {
    return { url, state: 'not_checked', host, reason: 'ip_literal' }
  }
  if (!isConfigured(host, sites)) {
    return { url, state: 'not_checked', host, reason: 'not_a_configured_site' }
  }
  return { url, kind: 'check', host, target: `https://${host}${parsed.pathname}` }
}

const errorCode = (error: unknown): string => {
  const code = isRecord(error) ? error.code : undefined
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/u.test(code) ? code : 'FETCH_FAILED'
}

const POLICY_CODES = new Set(['PLUGIN_CAPABILITY_DENIED', 'PLUGIN_SECURITY_VIOLATION'])

const redirectOf = (target: string, response: FetchedResponse): string | null => {
  if (response.status < 300 || response.status > 399) return null
  const entry = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'location')
  const location = entry?.[1][0]
  if (location === undefined) return null
  try {
    return new URL(location, target).toString()
  } catch {
    return location
  }
}

/** Classifies every URL, checks at most `SITE_CHECK_MAX_CHECKS` of them (in parallel). */
export const checkSites = async (
  report: SiteReport,
  sites: readonly string[],
  fetch: SiteFetchPort,
  nowMs: () => number = Date.now
): Promise<SiteCheckResult> => {
  const seenTargets = new Set<string>()
  let checks = 0
  const planned = report.urls.map((url): Planned => {
    const entry = plan(url, sites)
    if (!('kind' in entry)) return entry
    if (!seenTargets.has(entry.target)) {
      if (checks >= SITE_CHECK_MAX_CHECKS) {
        return { url, state: 'not_checked', host: entry.host, reason: 'over_limit' }
      }
      checks += 1
      seenTargets.add(entry.target)
    }
    return entry
  })
  const fetched = new Map<string, Promise<UrlOutcome>>()
  const run = (entry: Extract<Planned, { kind: 'check' }>): Promise<UrlOutcome> => {
    const started = nowMs()
    return fetch(entry.target).then(
      (response) => ({
        url: entry.url,
        state: 'checked',
        host: entry.host,
        target: entry.target,
        status: response.status,
        redirectTo: redirectOf(entry.target, response),
        durationMs: Math.max(0, nowMs() - started),
      }),
      (error: unknown) => {
        const code = errorCode(error)
        return POLICY_CODES.has(code)
          ? {
              url: entry.url,
              state: 'not_checked',
              host: entry.host,
              reason: 'refused_by_policy',
              code,
            }
          : {
              url: entry.url,
              state: 'failed',
              host: entry.host,
              target: entry.target,
              code,
              durationMs: Math.max(0, nowMs() - started),
            }
      }
    )
  }
  const outcomes = await Promise.all(
    planned.map(async (entry): Promise<UrlOutcome> => {
      if (!('kind' in entry)) return entry
      let pending = fetched.get(entry.target)
      if (pending === undefined) {
        pending = run(entry)
        fetched.set(entry.target, pending)
      }
      return { ...(await pending), url: entry.url }
    })
  )
  const hosts = [
    ...new Set(
      outcomes
        .filter((outcome) => outcome.host !== null && isConfigured(outcome.host, sites))
        .map((outcome) => outcome.host as string)
    ),
  ]
  return {
    emailMessageId: report.emailMessageId,
    hosts,
    outcomes,
    urlsOmitted: report.urlsOmitted,
  }
}

const REASON_TEXT: Record<NotCheckedReason, string> = {
  invalid_url: 'keine gültige URL',
  not_http: 'kein http(s)-Link',
  ip_literal: 'IP-Adresse statt Hostname',
  not_a_configured_site: 'keine konfigurierte Website',
  over_limit: `über dem Limit von ${SITE_CHECK_MAX_CHECKS} Prüfungen pro Nachricht`,
  refused_by_policy: 'von der Netzwerk-Richtlinie abgelehnt',
}

const shown = (url: string): string =>
  url.length > SHOWN_URL_LIMIT ? `${url.slice(0, SHOWN_URL_LIMIT)}… (gekürzt)` : url

export const outcomeLine = (outcome: UrlOutcome): string => {
  const url = shown(outcome.url)
  switch (outcome.state) {
    case 'checked': {
      const redirect = outcome.redirectTo === null ? '' : ` → ${shown(outcome.redirectTo)}`
      return `${url} — HTTP ${outcome.status}${redirect}, ${outcome.durationMs} ms`
    }
    case 'failed':
      return `${url} — Fehler: ${outcome.code} nach ${outcome.durationMs} ms`
    case 'not_checked':
      return `${url} — nicht geprüft: ${REASON_TEXT[outcome.reason]}${
        outcome.code === undefined ? '' : ` (${outcome.code})`
      }`
  }
}

/** Every URL as one line; if the decision text cannot hold them all, it says how many are missing. */
export const resultLines = (result: SiteCheckResult, receivedAt: string | null): string[] => {
  const header = `E-Mail-Nachricht ${result.emailMessageId}${
    receivedAt === null ? '' : `, empfangen ${receivedAt}`
  }`
  const lines = result.outcomes.map(outcomeLine)
  if (result.urlsOmitted > 0) {
    lines.push(`${result.urlsOmitted} weitere URL(s) wurden von Core nicht übermittelt (Limit).`)
  }
  const kept = [header]
  let length = header.length
  for (const [index, line] of lines.entries()) {
    const missing = lines.length - index
    const tail = `… ${missing} weitere Zeile(n) passen nicht in den Entscheidungstext.`
    const remainingAfter = lines.length - index - 1
    const needed = line.length + 1 + (remainingAfter > 0 ? tail.length + 1 : 0)
    if (length + needed > QUESTION_LIMIT) {
      kept.push(tail)
      break
    }
    kept.push(line)
    length += line.length + 1
  }
  return kept
}

export const siteReportDecisionId = (emailMessageId: string): string =>
  `${SITE_REPORT_DECISION_PREFIX}${emailMessageId}`

/** The decision to ask, or null when no URL named a configured site. */
export const siteReportDecision = (
  report: SiteReport,
  result: SiteCheckResult
): DecisionInput | null => {
  if (result.hosts.length === 0) return null
  return {
    title: `Website-Meldung: ${result.hosts.join(', ')}`.slice(0, 500),
    question: resultLines(result, report.receivedAt).join('\n'),
    status: 'proposed',
    decision: '',
    workItemId: null,
    options: SITE_REPORT_OPTIONS.map((option) => ({ ...option })),
    recipients: result.hosts
      .slice(0, 20)
      .map((host) => ({ kind: 'host' as const, id: host, label: host })),
  }
}

export interface SiteCheckPorts {
  readonly storage: WorkItemStoragePort
  readonly tenantId: string
  /** The installation's effective settings (`invocation.settings`). */
  readonly settings: unknown
  readonly fetch: SiteFetchPort
  readonly nowMs?: () => number
}

export type SiteCheckOutcome =
  | { readonly outcome: 'exists'; readonly decision_id: string }
  | { readonly outcome: 'no_configured_site'; readonly result: SiteCheckResult }
  | {
      readonly outcome: 'asked'
      readonly decision_id: string
      readonly result: SiteCheckResult
      readonly written: DecisionUpsertOutcome
    }

/**
 * The `site.check` handler without the SDK: an existing `site-report:<id>` decision ends it before
 * anything is fetched; otherwise every URL is checked or explained and, when a configured site was
 * named, the decision is asked under that fixed id. Null for malformed input.
 */
export const runSiteCheck = async (
  input: unknown,
  ports: SiteCheckPorts
): Promise<SiteCheckOutcome | null> => {
  const report = parseSiteReportInput(input)
  if (report === null) return null
  const decisionId = siteReportDecisionId(report.emailMessageId)
  if ((await readStoredDecision(ports.storage, decisionId)) !== null) {
    return { outcome: 'exists', decision_id: decisionId }
  }
  const nowMs = ports.nowMs ?? Date.now
  const result = await checkSites(report, parseSites(ports.settings), ports.fetch, nowMs)
  const decision = siteReportDecision(report, result)
  if (decision === null) return { outcome: 'no_configured_site', result }
  const written = await upsertStoredDecision(
    ports.storage,
    { tenantId: ports.tenantId, newId: () => decisionId, nowMs },
    decision
  )
  return { outcome: 'asked', decision_id: decisionId, result, written }
}
