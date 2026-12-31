import { randomUUID } from 'node:crypto'

import type { CoreEventTriggerInputV1, JsonValue } from '@sara/plugin-contracts'
import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'

import { createDefaultInvocationService } from './default-invocation-service'
import {
  DevControlItemsService,
  type DevControlInstallationRef,
} from './runner-host/dev-control-work-items'
import type { InstallationInvocationService } from './runner-host/installation-invocation'

/**
 * PLG-L04 S1: a newly synced inbound email that names a URL becomes one `site.check` invocation of
 * the tenant's ACTIVE dev-control installation (`core_event`), which checks the configured sites
 * and asks the result on Settings -> Entscheidungen.
 *
 * What leaves Core is only the message id, its receipt time and the URLs found in its text or HTML
 * (mailbox scope, V2): never the sender, the subject or the body. Only a row the upsert INSERTED
 * counts -- a re-sync of the same message updates it and invokes nothing -- and only when it is
 * inbound and not deleted.
 *
 * Fire and forget: `notify` never throws and never delays the sync; runs are queued one at a time. Every invocation that reaches a
 * visible installation is audited by `InstallationInvocationService` (`plugin_audit`, succeeded /
 * failed / denied); anything that goes wrong here is additionally one log line. No installation,
 * or one that is not active, invokes nothing. There is no environment switch here: the active
 * installation and its `sites` list decide, the same on Demo, Dev and App.
 */

export const EMAIL_SITE_REPORT_EVENT_TYPE = 'core.email_message.received.v1'
export const EMAIL_SITE_REPORT_HANDLER = 'site.check'
/** The built-in Core subscription this hook stands for (there is no subscription row). */
export const EMAIL_SITE_REPORT_SUBSCRIPTION_ID = '5a7e0c4e-1f04-4c0d-8e11-000000000104'
export const EMAIL_SITE_REPORT_ACTOR = { type: 'system', id: 'core.email-site-report' } as const
/** At most this many URLs are sent; the count of the rest travels as `urls_omitted`. */
export const EMAIL_SITE_REPORT_MAX_URLS = 20
const MAX_URL_LENGTH = 2048

export interface UpsertedEmailMessage {
  readonly tenantId: string
  readonly emailMessageId: string
  /** True only when the upsert inserted the row (not when it updated an existing one). */
  readonly inserted: boolean
  readonly direction: 'inbound' | 'outbound'
  readonly deleted: boolean
  readonly receivedAt: Date | null
  readonly bodyText: string | null
  readonly bodyHtml: string | null
}

export interface ExtractedUrls {
  readonly urls: readonly string[]
  readonly omitted: number
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

const decodeEntities = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, name: string) => {
    if (name.startsWith('#x') || name.startsWith('#X')) {
      return String.fromCodePoint(Number.parseInt(name.slice(2), 16) || 32)
    }
    if (name.startsWith('#')) return String.fromCodePoint(Number.parseInt(name.slice(1), 10) || 32)
    return ENTITIES[name.toLowerCase()] ?? whole
  })

/** The visible text of an HTML body (scripts and styles removed, tags become spaces). */
const htmlText = (html: string): string =>
  decodeEntities(
    html
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ' ')
      .replace(/<!--[\s\S]*?-->/gu, ' ')
      .replace(/<[^>]+>/gu, ' ')
  )

const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu
const SCHEMED = /\bhttps?:\/\/[^\s<>"'`]+/giu
// A bare host with an optional path: not preceded by `@`, `/`, `.` or a word character (so the
// domain of an email address or a URL already matched is not taken twice).
const BARE_HOST =
  /(?<![@/.\w-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5})?(?:\/[^\s<>"'`]*)?/giu
// File names look like hosts ("bild.png"); these endings are never taken as a bare host.
const FILE_ENDINGS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'bmp',
  'svg',
  'webp',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'txt',
  'csv',
  'zip',
  'rar',
  'eml',
  'msg',
  'ics',
  'vcf',
  'mp3',
  'mp4',
  'mov',
  'htm',
  'html',
  'php',
  'js',
  'css',
  'json',
  'xml',
  'exe',
  'dll',
  'tmp',
  'log',
])
const TRAILING = /[.,;:!?)\]}'"»]+$/u

const clean = (url: string): string => url.replace(TRAILING, '')

const bareHosts = (text: string): string[] =>
  [...text.replace(SCHEMED, ' ').matchAll(BARE_HOST)]
    .map((match) => clean(match[0]))
    .filter((candidate) => {
      const host = candidate.split(/[/:]/u)[0]!
      const ending = host.slice(host.lastIndexOf('.') + 1).toLowerCase()
      return !FILE_ENDINGS.has(ending)
    })

/**
 * Every http(s) URL and bare host in the plain text and the HTML (link targets plus visible text),
 * in order of appearance, deduplicated. Beyond `EMAIL_SITE_REPORT_MAX_URLS` the URLs are counted,
 * not sent -- the plugin says how many were left out.
 */
export const extractReportedUrls = (
  bodyText: string | null,
  bodyHtml: string | null
): ExtractedUrls => {
  const found: string[] = []
  const add = (text: string) => {
    for (const match of text.matchAll(SCHEMED)) found.push(clean(match[0]))
    found.push(...bareHosts(text))
  }
  if (bodyText) add(bodyText)
  if (bodyHtml) {
    for (const match of bodyHtml.matchAll(HREF)) {
      const target = decodeEntities((match[1] ?? match[2] ?? match[3] ?? '').trim())
      if (/^https?:\/\//iu.test(target)) found.push(target)
    }
    add(htmlText(bodyHtml))
  }
  const unique = [...new Set(found.filter((url) => url.length > 0 && url.length <= MAX_URL_LENGTH))]
  return {
    urls: unique.slice(0, EMAIL_SITE_REPORT_MAX_URLS),
    omitted: Math.max(0, unique.length - EMAIL_SITE_REPORT_MAX_URLS),
  }
}

/** The `core_event` trigger input: the event carries id, receipt time and URLs -- nothing else. */
export const buildEmailSiteReportTrigger = (
  message: Pick<UpsertedEmailMessage, 'tenantId' | 'emailMessageId' | 'receivedAt'>,
  extracted: ExtractedUrls,
  now: Date = new Date()
): CoreEventTriggerInputV1 => {
  const at = now.toISOString()
  return {
    trigger_input_version: 1,
    invocation_type: 'core_event',
    subscription_id: EMAIL_SITE_REPORT_SUBSCRIPTION_ID,
    event_pattern: EMAIL_SITE_REPORT_EVENT_TYPE,
    event_filter_sha256: null,
    replay: false,
    delivered_at: at,
    event: {
      specversion: '1.0',
      id: randomUUID(),
      type: EMAIL_SITE_REPORT_EVENT_TYPE,
      source: 'core/email-sync',
      time: at,
      tenant_id: message.tenantId,
      subject: message.emailMessageId,
      correlation_id: randomUUID(),
      producer: { id: 'core.email-sync', sequence: 0 },
      data: {
        email_message_id: message.emailMessageId,
        received_at: message.receivedAt?.toISOString() ?? null,
        urls: [...extracted.urls],
        urls_omitted: extracted.omitted,
      },
    },
  }
}

export type EmailSiteReportOutcome =
  | 'not_eligible'
  | 'no_urls'
  | 'not_installed'
  | 'invoked'
  | 'failed'

export interface EmailSiteReportLog {
  info(fields: Record<string, unknown>, message: string): void
  warn(fields: Record<string, unknown>, message: string): void
}

export interface DevControlEmailReportDependencies {
  readonly resolveInstallation: (tenantId: string) => Promise<DevControlInstallationRef | null>
  /**
   * The invocation service. `invocationType: 'core_event'` asks for a `core_event` dispatch
   * (PLG-L04 T2, provided by the network-ports change); a service without it runs `test`, which the
   * `site.check` declaration refuses -- audited as a failed run, never a silent success.
   */
  readonly invocations: {
    invoke(
      input: Parameters<InstallationInvocationService['invoke']>[0] & {
        readonly invocationType: 'core_event'
      }
    ): ReturnType<InstallationInvocationService['invoke']>
  }
  readonly log?: EmailSiteReportLog
}

const consoleLog: EmailSiteReportLog = {
  info: (fields, message) => console.info(`[dev-control-email-report] ${message}`, fields),
  warn: (fields, message) => console.warn(`[dev-control-email-report] ${message}`, fields),
}

export class DevControlEmailReportHook {
  constructor(private readonly dependencies: DevControlEmailReportDependencies) {}

  /**
   * One run at a time, in arrival order (the handler declares `max_concurrency: 1`): a first sync
   * that inserts many messages queues their runs instead of spawning a child per message at once.
   */
  private queue: Promise<unknown> = Promise.resolve()

  /** Called by the email upsert. Never throws, never awaited by the sync. */
  notify(message: UpsertedEmailMessage): void {
    if (!message.inserted || message.direction !== 'inbound' || message.deleted) return
    const run = this.queue.then(() => this.handle(message))
    this.queue = run.catch(() => undefined)
    void run.catch((error: unknown) => {
      this.log.warn(
        {
          tenant_id: message.tenantId,
          email_message_id: message.emailMessageId,
          error: error instanceof Error ? error.name : 'unknown',
        },
        'site report hook failed'
      )
    })
  }

  async handle(message: UpsertedEmailMessage): Promise<EmailSiteReportOutcome> {
    if (!message.inserted || message.direction !== 'inbound' || message.deleted) {
      return 'not_eligible'
    }
    const extracted = extractReportedUrls(message.bodyText, message.bodyHtml)
    if (extracted.urls.length === 0) return 'no_urls'
    const fields = { tenant_id: message.tenantId, email_message_id: message.emailMessageId }
    const installation = await this.dependencies.resolveInstallation(message.tenantId)
    if (installation === null || installation.state !== 'active') return 'not_installed'
    try {
      const invoked = await this.dependencies.invocations.invoke({
        tenantId: message.tenantId,
        installationId: installation.installationId,
        handler: EMAIL_SITE_REPORT_HANDLER,
        input: buildEmailSiteReportTrigger(message, extracted) as unknown as JsonValue,
        actor: EMAIL_SITE_REPORT_ACTOR,
        invocationType: 'core_event',
      })
      const outcome = invoked.outcome
      const succeeded =
        outcome.status === 'completed' && outcome.completion.attemptState === 'succeeded'
      if (!succeeded) {
        this.log.warn(
          {
            ...fields,
            installation_id: installation.installationId,
            status: outcome.status,
            code: outcome.status === 'completed' ? (outcome.completion.error?.code ?? null) : null,
          },
          'site.check did not succeed'
        )
        return 'failed'
      }
      return 'invoked'
    } catch (error) {
      this.log.warn(
        {
          ...fields,
          installation_id: installation.installationId,
          code: (error as { code?: unknown })?.code ?? null,
        },
        'site.check was not run'
      )
      return 'failed'
    }
  }

  private get log(): EmailSiteReportLog {
    return this.dependencies.log ?? consoleLog
  }
}

let defaultHook: DevControlEmailReportHook | null = null

/** The process-wide hook on Core's `sara_app` pool, composed on first use. */
export const devControlEmailReportHook = (): DevControlEmailReportHook => {
  if (defaultHook === null) {
    const db = getDatabase() as unknown as Kysely<any>
    const invocations = createDefaultInvocationService()
    const items = new DevControlItemsService({ db, invocations })
    defaultHook = new DevControlEmailReportHook({
      resolveInstallation: (tenantId) => items.resolveInstallation(tenantId),
      invocations,
    })
  }
  return defaultHook
}
