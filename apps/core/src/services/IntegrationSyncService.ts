import {captureInboxUnreadCount} from './InboxUnreadCount'
import {refreshStoredImapReadState} from './ImapReadStateSync'
import { OAuthReconnectRequiredError } from './OAuthReconnectRequired'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { findExactMicrosoftSyncMessage } from '../db/repositories/emailMessage'
import {
  integrationAccountService,
  type IntegrationAccountRecord,
} from './IntegrationAccountService'
import { externalSyncService } from './ExternalSyncService'
import { CalDavError } from './CalDavClient'
import {
  type CalendarSyncPreferences,
  type ContactsSyncPreferences,
  type EmailSyncPreferences,
  integrationSyncProfileService,
  type IntegrationSyncProfile,
  type SyncAccountScope,
  type SyncProduct,
  type SyncProfileProvider,
  type SyncTrigger,
} from './IntegrationSyncProfileService'

export interface ProviderSyncRequest {
  account_scope: SyncAccountScope | 'selected' | 'connected_account'
  selected_account_id?: string
  products: SyncProduct[]
  calendar_preferences: CalendarSyncPreferences
  contacts_preferences: ContactsSyncPreferences
  email_preferences: EmailSyncPreferences
  dry_run?: boolean
  /** Transient canonical local parent selector; never saved as a sync preference. */
  message_ref?: string
  /** Server-owned durable manual IMAP job; never accepted as a client sync preference. */
  background_job_id?: string
  /** Observability only; this never grants an account, provider or write permission. */
  origin?: 'acceptance' | 'lane_test'
  /** Optional campaign key: background IMAP import chunks sharing it update ONE bell entry. */
  notification_group?: string
}

export interface ProviderSyncExecutionResult {
  success: boolean
  scope?: { kind: 'exact_message'; message_ref: string; account_wide_complete: false }
  status?: 'exact_message_completed' | 'exact_message_incomplete'
  acquisition?: { scope: 'exact_message'; enumeration: 'complete' | 'incomplete'; content: string }
  account_scope: ProviderSyncRequest['account_scope']
  accounts_scanned: number
  results: {
    calendar?: AggregatedProductSyncResult
    contacts?: AggregatedProductSyncResult
    email?: AggregatedProductSyncResult
  }
  accounts: any[]
  errors?: string[]
}

interface AggregatedProductSyncResult {
  success: boolean
  synced_count: number
  created: number
  updated: number
  deleted: number
  skipped: number
  errors: string[]
}

function aggregateProductResults(
  items: Array<any>,
  product: SyncProduct
): AggregatedProductSyncResult {
  const initial: AggregatedProductSyncResult = {
    success: true,
    synced_count: 0,
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: [],
  }

  for (const item of items) {
    const result = item?.[product]
    if (!result) continue
    initial.success = initial.success && Boolean(result.success)
    initial.synced_count += Number(result.synced_count || 0)
    initial.created += Number(result.created || 0)
    initial.updated += Number(result.updated || 0)
    initial.deleted += Number(result.deleted || 0)
    initial.skipped += Number(result.skipped || 0)
    if (Array.isArray(result.errors)) {
      initial.errors.push(...result.errors.filter((entry: unknown) => typeof entry === 'string'))
    }
  }

  return initial
}

function failedProductResult(message: string): AggregatedProductSyncResult {
  return {
    success: false,
    synced_count: 0,
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: [message],
  }
}

/**
 * Lifetime a product sync must still have in front of it before it is allowed to start.
 *
 * Provider access tokens live about an hour. A long calendar phase can consume most of that, so the
 * mail product used to start on a token with seconds left and died with
 * `Lifetime validation failed, the token is expired.` mid-run. Asking for this margin per product
 * refreshes early when the remaining lifetime is thin, and stays a cheap no-op otherwise.
 */
const PRODUCT_TOKEN_EXPIRY_MARGIN_MS = 5 * 60_000

const AUTH_EXPIRED_MARKERS = [
  'lifetime validation failed',
  'invalidauthenticationtoken',
  'token is expired',
  'token has expired',
  'access token expired',
  'invalid authentication credentials',
  'invalid credentials',
  'unauthenticated',
  'unauthorized',
]

function containsAuthExpiredMarker(text: unknown): boolean {
  if (typeof text !== 'string' || text.length === 0) return false
  const normalized = text.toLowerCase()
  return AUTH_EXPIRED_MARKERS.some((marker) => normalized.includes(marker))
}

function authStatusCode(error: any): number | null {
  const raw =
    error?.statusCode ??
    error?.status ??
    error?.code ??
    error?.response?.status ??
    error?.response?.statusCode
  const numeric = Number(raw)
  return Number.isFinite(numeric) ? numeric : null
}

/** A thrown provider error that a token refresh could plausibly fix. */
function isAuthExpiredError(error: unknown): boolean {
  if (!error) return false
  if (authStatusCode(error) === 401) return true
  const candidate = error as any
  return [
    candidate?.message,
    candidate?.response?.data?.error?.message,
    candidate?.response?.data?.error?.code,
    candidate?.response?.data?.error_description,
  ].some(containsAuthExpiredMarker)
}

/**
 * The provider sync methods swallow their failures into `{ success: false, errors: [...] }` instead
 * of throwing, so an expired token mid-product arrives here as a failed result, not an exception.
 */
function isAuthExpiredSyncResult(result: any): boolean {
  if (!result || result.success !== false) return false
  const messages: unknown[] = []
  for (const bucket of [result, result.calendar, result.contacts, result.email]) {
    if (Array.isArray(bucket?.errors)) messages.push(...bucket.errors)
  }
  return messages.some(containsAuthExpiredMarker)
}

function toMailWindow(
  preferences: EmailSyncPreferences
): '6m' | '1y' | '2y' | '3y' | 'all' | undefined {
  if (preferences.range_mode === 'all') return 'all'
  if (preferences.range_mode === 'future') return undefined
  const monthsBack = preferences.months_back ?? 6
  if (monthsBack <= 6) return '6m'
  if (monthsBack <= 12) return '1y'
  if (monthsBack <= 24) return '2y'
  return '3y'
}

export class IntegrationSyncService {
  buildRequestFromProfile(
    profile: IntegrationSyncProfile,
    options?: Partial<ProviderSyncRequest>
  ): ProviderSyncRequest {
    return {
      account_scope: options?.account_scope || profile.default_account_scope,
      products: Array.isArray(options?.products)
        ? options.products
        : profile.periodic_sync_products,
      calendar_preferences: options?.calendar_preferences || profile.calendar_preferences,
      contacts_preferences: options?.contacts_preferences || profile.contacts_preferences,
      email_preferences: options?.email_preferences || profile.email_preferences,
      selected_account_id: options?.selected_account_id,
      dry_run: options?.dry_run || false,
      message_ref: options?.message_ref,
    }
  }

  async getProfileBackedRequest(
    tenantId: string,
    userId: string,
    provider: SyncProfileProvider,
    options?: Partial<ProviderSyncRequest>
  ): Promise<ProviderSyncRequest> {
    const profile = await integrationSyncProfileService.getProfile(tenantId, userId, provider)
    return this.buildRequestFromProfile(profile, options)
  }

  async runProviderSync(input: {
    tenantId: string
    userId: string
    provider: SyncProfileProvider
    request: ProviderSyncRequest
    trigger: SyncTrigger
    connectedAccountId?: string
  }): Promise<ProviderSyncExecutionResult> {
    const products = Array.from(new Set(input.request.products))
    if (input.provider === 'caldav' &&
      (input.request.dry_run || products.some(product => product === 'email'))) {
      throw new Error('CalDAV supports calendar and contacts sync only')
    }
    const messageRef = input.request.message_ref
    if (
      messageRef !== undefined &&
      (!/^email_message:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        messageRef
      ) ||
        input.provider !== 'microsoft' ||
        input.trigger !== 'manual' ||
        input.request.dry_run ||
        input.request.account_scope !== 'selected' ||
        !input.request.selected_account_id ||
        products.length !== 1 ||
        products[0] !== 'email' ||
        (input.connectedAccountId &&
          input.connectedAccountId !== input.request.selected_account_id))
    )
      throw new Error(
        'Exact message sync requires a local message reference and one selected Microsoft email account'
      )
    if (products.length === 0) {
      return {
        success: true,
        account_scope: input.request.account_scope,
        accounts_scanned: 0,
        results: {},
        accounts: [],
      }
    }

    if (input.provider === 'imap' && products.some((product) => product !== 'email')) {
      throw new Error('IMAP supports email sync only')
    }

    let accounts: IntegrationAccountRecord[] = []
    if (
      input.request.account_scope === 'connected_account' ||
      input.request.account_scope === 'selected'
    ) {
      const selectedAccountId = input.connectedAccountId || input.request.selected_account_id
      if (!selectedAccountId) {
        throw new Error('selected_account_id is required for selected-account sync scope')
      }
      accounts = (
        await integrationAccountService.getActiveAccounts(
          input.tenantId,
          input.userId,
          input.provider
        )
      ).filter((account) => account.id === selectedAccountId)
    } else {
      accounts = await integrationAccountService.getSyncAccounts(
        input.tenantId,
        input.userId,
        input.provider,
        input.request.account_scope
      )
    }

    if (accounts.length === 0) {
      throw new Error(`${input.provider} integration not connected`)
    }

    // Resolve the current local source under sync ownership, before any token refresh or egress.
    // A shared mailbox read grant deliberately does not grant permission to synchronize it.
    let exactMessage: { messageId: string; sourceObjectId: string } | undefined
    if (messageRef !== undefined) {
      const account = accounts[0]
      if (
        accounts.length !== 1 ||
        account.tenant_id !== input.tenantId ||
        account.user_id !== input.userId ||
        account.provider !== 'microsoft'
      ) {
        throw new Error('Exact message sync source unavailable or not authorized')
      }
      const messageId = messageRef.slice('email_message:'.length)
      const parent = await findExactMicrosoftSyncMessage(
        { tenantId: input.tenantId }, { messageId, userId: input.userId, accountId: account.id }
      )
      if (!parent?.source_object_id)
        throw new Error('Exact message sync source unavailable or not authorized')
      exactMessage = { messageId: parent.id, sourceObjectId: parent.source_object_id }
    }

    const perAccountResults: any[] = []
    for (const account of accounts) {
      if (input.provider === 'imap') {
        const email = input.request.dry_run
          ? await externalSyncService.previewImapMail(input.tenantId, input.userId, account, {
              maxResults: input.request.email_preferences.max_results || undefined,
              rangeMode: input.request.email_preferences.range_mode,
              monthsBack: input.request.email_preferences.months_back || undefined,
              folderMode: input.request.email_preferences.folder_mode || 'default',
              selectedFolderSourceIds:
                input.request.email_preferences.selected_folder_source_ids || [],
              includeSent: input.request.email_preferences.include_sent !== false,
              includeExcludedFolderRoles:
                input.request.email_preferences.include_excluded_folder_roles || [],
              resumeMode: input.request.email_preferences.resume_mode || 'restart',
              downloadAttachments: input.request.email_preferences.download_attachments === true,
              maxAttachmentBytes:
                input.request.email_preferences.max_attachment_bytes || 25 * 1024 * 1024,
            })
          : await externalSyncService.syncImapMail(input.tenantId, input.userId, account, {
              maxResults: input.request.email_preferences.max_results || undefined,
              rangeMode: input.request.email_preferences.range_mode,
              monthsBack: input.request.email_preferences.months_back || undefined,
              folderMode: input.request.email_preferences.folder_mode || 'default',
              selectedFolderSourceIds:
                input.request.email_preferences.selected_folder_source_ids || [],
              includeSent: input.request.email_preferences.include_sent !== false,
              includeExcludedFolderRoles:
                input.request.email_preferences.include_excluded_folder_roles || [],
              resumeMode: input.request.email_preferences.resume_mode || 'restart',
              downloadAttachments: input.request.email_preferences.download_attachments === true,
              maxAttachmentBytes:
                input.request.email_preferences.max_attachment_bytes || 25 * 1024 * 1024,
              syncContext: {
                trigger: input.trigger,
                requestProfile: input.request,
              },
            })

        if(!input.request.dry_run&&email.success&&!email.paused_for_worker_drain){
          await captureInboxUnreadCount(account)
          let readState:Record<string,unknown>
          try{readState=await refreshStoredImapReadState(account)}
          catch{readState={complete:false,error_code:'IMAP_READ_FLAGS_SYNC_FAILED'}}
          readState={...readState,as_of:new Date().toISOString()}
          Object.assign(email,{read_state:readState})
          // Preserve source cursors atomically; this is coverage of the SAME sync, not a new job.
          await sql`UPDATE integration_account SET delta_cursor=jsonb_set(coalesce(delta_cursor,'{}'::jsonb),
            '{__read_state}',${JSON.stringify(readState)}::jsonb,true)
            WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid AND id=${account.id}::uuid`.execute(getDatabase())
        }

        perAccountResults.push({
          account: {
            id: account.id,
            label: account.account_label,
            email: account.account_email,
          },
          success: email.success,
          email,
        })
        continue
      }

      const syncContext = {
        trigger: input.trigger,
        requestProfile: input.request,
      }

      if (input.provider === 'caldav') {
        const merged: Record<string, any> = {
          account: { id: account.id, label: account.account_label, email: account.account_email }, success: true,
        }
        // Each product runs, records and fails on its own.
        for (const product of products as ('calendar' | 'contacts')[]) {
          if (account.enabled_products?.[product] === false) continue
          try {
            const result: any = product === 'contacts'
              ? await externalSyncService.syncCardDav(input.tenantId, input.userId, account, { syncContext })
              : await externalSyncService.syncCalDav(input.tenantId, input.userId, account, { syncContext })
            merged.success = merged.success && result.success
            merged[product] = result[product]
          } catch (error) {
            merged.success = false
            merged[product] = failedProductResult(error instanceof CalDavError ? error.code : 'CALDAV_SYNC_FAILED')
          }
        }
        perAccountResults.push(merged)
        continue
      }

      const runProductSync = async (product: SyncProduct, accessToken: string) =>
        input.provider === 'google'
          ? externalSyncService.syncGoogle(
              input.tenantId,
              input.userId,
              account,
              accessToken,
              product,
              {
                rangeMode: input.request.calendar_preferences.range_mode,
                monthsBack: input.request.calendar_preferences.months_back || undefined,
                contactsLimit:
                  input.request.contacts_preferences.limit_mode === 'number'
                    ? input.request.contacts_preferences.limit || undefined
                    : undefined,
                maxMailResults: input.request.email_preferences.max_results || undefined,
                window: toMailWindow(input.request.email_preferences),
                emailRangeMode: input.request.email_preferences.range_mode,
                emailMonthsBack: input.request.email_preferences.months_back || undefined,
                emailResumeMode: input.request.email_preferences.resume_mode || 'continue',
                downloadAttachments: input.request.email_preferences.download_attachments === true,
                maxAttachmentBytes:
                  input.request.email_preferences.max_attachment_bytes || 25 * 1024 * 1024,
                threadRefresh:
                  input.request.email_preferences.thread_refresh ||
                  (input.request.email_preferences.range_mode === 'all' ||
                  input.request.email_preferences.range_mode === 'months'
                    ? 'defer'
                    : 'inline'),
                syncContext,
              }
            )
          : externalSyncService.syncMicrosoft(
              input.tenantId,
              input.userId,
              account,
              accessToken,
              product,
              {
                window: toMailWindow(input.request.email_preferences),
                maxMailResults: input.request.email_preferences.max_results || undefined,
                rangeMode: input.request.calendar_preferences.range_mode,
                monthsBack: input.request.calendar_preferences.months_back || undefined,
                contactsLimit:
                  input.request.contacts_preferences.limit_mode === 'number'
                    ? input.request.contacts_preferences.limit || undefined
                    : undefined,
                emailRangeMode: input.request.email_preferences.range_mode,
                emailMonthsBack: input.request.email_preferences.months_back || undefined,
                exactMessage,
                downloadAttachments: input.request.email_preferences.download_attachments === true,
                maxAttachmentBytes:
                  input.request.email_preferences.max_attachment_bytes || 25 * 1024 * 1024,
                syncContext,
              }
            )

      /**
       * Token freshness is per product, not per account: every product starts from a token that is
       * still valid for the whole product run, and an auth failure that still slips through
       * mid-product buys exactly one refresh and one retry. A second failure is returned as-is and
       * recorded as an honest product failure by the caller.
       */
      const runProductWithTokenFreshness = async (product: SyncProduct) => {
        const getToken = async (options: { forceRefresh?: boolean; expiryMarginMs?: number }) => {
          try {
            return await integrationAccountService.getValidAccessToken(account, options)
          } catch (error) {
            // ExternalSyncService owns runs after token acquisition. Failure before that boundary
            // still needs a durable failed run; never present a rejected grant as an idle account.
            const runId = await integrationAccountService.startSyncRun(
              input.tenantId, input.userId, account.id, product === 'email' ? 'mail' : product,
              'delta', { runTrigger: input.trigger, requestProfile: input.request }
            )
            await integrationAccountService.completeSyncRun(runId, 'error', {}, {
              code: error instanceof OAuthReconnectRequiredError ? error.code : 'TOKEN_ACQUISITION_FAILED',
              message: error instanceof OAuthReconnectRequiredError ? error.message : 'Anmeldung konnte nicht erneuert werden',
            })
            throw error
          }
        }
        const accessToken = await getToken({
          expiryMarginMs: PRODUCT_TOKEN_EXPIRY_MARGIN_MS,
        })

        try {
          const result = await runProductSync(product, accessToken)
          if (!isAuthExpiredSyncResult(result)) return result
        } catch (error) {
          if (!isAuthExpiredError(error)) throw error
        }

        const refreshedAccessToken = await getToken({
          forceRefresh: true,
        })
        return runProductSync(product, refreshedAccessToken)
      }

      const mergedResult: Record<string, any> = {
        account: {
          id: account.id,
          label: account.account_label,
          email: account.account_email,
        },
        success: true,
      }

      for (const product of products) {
        try {
          const syncResult = await runProductWithTokenFreshness(product)
          if(product==='email'&&!input.request.dry_run&&syncResult.success&&!messageRef)
            await captureInboxUnreadCount(account)

          mergedResult.success = mergedResult.success && syncResult.success
          if (syncResult.calendar) mergedResult.calendar = syncResult.calendar
          if (syncResult.contacts) mergedResult.contacts = syncResult.contacts
          if (syncResult.email) mergedResult.email = syncResult.email
        } catch (error) {
          // One failing product must not cancel the remaining products of the same account.
          // Before this guard a failing calendar sync meant mail was never attempted at all.
          const message = messageRef
            ? 'Exact message acquisition unavailable'
            : error instanceof Error
              ? error.message
              : String(error)
          mergedResult.success = false
          mergedResult[product] = failedProductResult(
            `${input.provider} ${product} sync failed: ${message}`
          )
        }
      }

      perAccountResults.push(mergedResult)
    }

    const calendar = aggregateProductResults(perAccountResults, 'calendar')
    const contacts = aggregateProductResults(perAccountResults, 'contacts')
    const email = aggregateProductResults(perAccountResults, 'email')
    const errors = [...calendar.errors, ...contacts.errors, ...email.errors]

    return {
      success: perAccountResults.every((item) => item.success),
      ...(messageRef
        ? {
            scope: {
              kind: 'exact_message' as const,
              message_ref: messageRef,
              account_wide_complete: false as const,
            },
            acquisition: perAccountResults[0]?.email?.acquisition,
            status: perAccountResults.every((item) => item.success)
              ? ('exact_message_completed' as const)
              : ('exact_message_incomplete' as const),
          }
        : {}),
      account_scope: input.request.account_scope,
      accounts_scanned: perAccountResults.length,
      results: {
        ...(products.includes('calendar') ? { calendar } : {}),
        ...(products.includes('contacts') ? { contacts } : {}),
        ...(products.includes('email') ? { email } : {}),
      },
      accounts: perAccountResults,
      ...(errors.length > 0 ? { errors } : {}),
    }
  }
}

export const integrationSyncService = new IntegrationSyncService()
