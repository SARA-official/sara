'use client'

import { useContext, useEffect, useRef, useState } from 'react'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogFooter,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  InfoPopover as InfoText,
  Input,
  Label,
  Progress,
  SaraIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  StatusDot,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  useToast,
} from '@/design-system'
import type { OAuthReconnectAccount } from './WorkspaceOAuthApplications'
import { connectedLine, connectedParts } from '@/features/provider-connect/line'
import { providerConnectMessages } from '@/features/provider-connect/messages'
import { ProviderConnectForm } from '@/features/provider-connect/ProviderConnectForm'
import { davForMailbox, davProducts, ProviderConnectionParts, type DavAccount, type DavPart } from './ProviderConnectionParts'
import {
  summariseIntegrationRefresh,
  type IntegrationRefreshOutcome,
} from './integration-refresh-outcome'
import {
  mailSetupDiscoveryRequestSchema,
  mailSetupDiscoveryResponseSchema,
  mailSetupDiscoveryErrorSchema,
  mailSetupConnectionErrorSchema,
  type MailSetupDiscoveryResponse,
  type MailSetupConnectionError,
} from '@sara/contracts'
import { cn } from '@/lib/utils'
import styles from './IntegrationsHub.module.css'
import accountStyles from './IntegrationAccounts.module.css'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getSyncHealth, type SyncHealthProduct, type SyncHealthResponse } from '@/lib/api/sync-health'
import { AuthContext } from '@/lib/supabase/auth-context'
import { describeWorkspaceScope } from './workspace-scope-label'
import { MailboxAddressRole, type MailboxAddressRoleValue } from './workspace-identity/MailboxAddressRole'
import { getOwnIdentity, setOwnIdentityEntry, type OwnIdentity } from '@/lib/api/own-identity'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { AccountGroup, AccountRow, DangerZone, InfoPopover } from './IntegrationAccountParts'
import { MailArchiveImportDialog, MailArchiveImports } from './MailArchiveImport'
import {
  deriveRowState,
  formatRelativeAgo,
  testAccountOrigin,
  type RowState,
} from './integration-account-view'
import {
  accountSyncAttention,
  currentAccountImport,
  formatMailImportProgress,
  formatAccountSyncTime,
  lastSuccessfulAccountSync,
  type AccountSyncFacts,
  canResumeMailImport,
  resumeMailImportPreferences,
  type MailImportRun,
  type ActiveMailSync,
  formatSyncTimestamp,
  type AccountSyncAttention,
} from './integration-sync-status'
import { RunStatusPanel } from '@/components/ux/RunStatusPanel'
import { StructuredErrorCard } from '@/components/ux/StructuredErrorCard'
import { GoogleBrandIcon, MicrosoftBrandIcon, type BrandIconProps } from '@/components/integrations/ProviderBrandIcons'
import {
  AccountMailArchiveError,
  archiveAccountMail,
  getAccountMailArchive,
  type AccountMailArchive,
  buildSyncRequestFromProfile,
  getOAuthClientConfig,
  getIntegrationSyncProfile,
  initiateOAuthReconnect,
  syncIntegration,
  type OAuthClientConfigSnapshot,
  type MailFolderSummary,
} from '@/lib/api/integrations'

type InvitationList = { missing: number; items: Array<{ title: string; message: string; method: string;
  organizer: string | null; date: string | null; state: string; links: { id: string; name: string }[] }> }

interface IntegrationStatus {
  provider: 'google' | 'microsoft' | 'imap' | 'telegram'
  status_access?: 'available' | 'authorization_limited' | 'unavailable'
  connected: boolean
  primary_account_id?: string | null
  primary_account_email?: string | null
  accountScope?: 'primary' | 'selected' | 'all' | null
  calendarSyncForwardMonths?: number
  lastSyncAt?: string
  appSecretRejected?: boolean
  credentialHealth?: {
    state: 'healthy' | 'reconnect_required' | 'attention_required'
    action: 'reconnect' | 'review_config' | null
    code?: string
    message: string | null
    checkedAt: string
  } | null
  accounts?: Array<{
    id: string
    label: string | null
    email: string | null
    status: string
    is_primary?: boolean
    host?: string | null
    port?: number | null
    secure?: boolean | null
    username?: string | null
    mail_import?: MailImportRun | null
    mail_import_preferences?: { range_mode?: 'months' | 'all' | 'future'; months_back?: number | null; [key: string]: unknown }
    mail_folders?: MailFolderSummary[]
    folder_count?: number
    future_sync_enabled?: boolean
    auto_sync_products?: Array<'calendar' | 'contacts' | 'email'>
    active_mail_sync?: ActiveMailSync | null
    sync_health?: 'ok' | 'overdue' | 'not_scheduled'
    sync_health_reason?: 'SCHEDULED' | 'SYNC_DISABLED' | 'MAIL_DISABLED' | 'TENANT_NOT_ADMITTED' | 'NEXT_SYNC_MISSING' | 'SYNC_OVERDUE'
    sync_health_since?: string | null
    effective_sync_enabled?: boolean
    heartbeat_sync_enabled?: boolean
    next_sync_at?: string | null
    next_retry_at?: string | null
    last_error?: unknown
    last_heartbeat_error?: unknown
    last_calendar_sync?: string | null
    last_contacts_sync?: string | null
    last_email_sync?: string | null
    last_mail_sync?: string | null
    last_delta_sync_at?: string | null
    last_full_sync_at?: string | null
    processing_attempts?: number
  }>
  futureSyncEnabledCount?: number
  future_sync_enabled_count?: number
  syncEnabled: {
    calendar: boolean
    contacts: boolean
    email: boolean
  }
  error?: string
}

function accountCredentialHealth(
  provider: IntegrationStatus, account: NonNullable<IntegrationStatus['accounts']>[number]
): IntegrationStatus['credentialHealth'] {
  if (account.status === 'error' &&
      (account.last_heartbeat_error as { code?: string } | null)?.code === 'OAUTH_RECONNECT_REQUIRED') {
    return { state: 'reconnect_required', action: 'reconnect', message: null, checkedAt: '' }
  }
  return provider.credentialHealth?.state !== 'reconnect_required' ||
    provider.primary_account_id === account.id || provider.accounts?.length === 1
    ? provider.credentialHealth : null
}

interface TelegramStatus {
  provider: 'telegram'
  configured: boolean
  enabled: boolean
  tenant_id: string
  credential_id: string | null
  version: number | null
  fingerprint: string | null
  rotated_at: string | null
  updated_at: string | null
  bindings_count: number
}

interface IntegrationSettingsProps {
  className?: string
  mode?: 'account' | 'workspace' | 'combined'
  presentation?: 'settings' | 'overview'
  canManageWorkspaceCredentials?: boolean
  applicationIssue?: OAuthProvider | null
  rejectedProviders?: readonly OAuthProvider[]
  rotatedProviders?: readonly OAuthProvider[]
  applicationsVisible?: boolean
  onMissingApplication?: (provider: OAuthProvider) => void
  /** Section heading rendered at the left of the account toolbar (settings presentation only). */
  header?: ReactNode
  onAccountStatus?: (status: {
    state: 'ready' | 'unavailable'
    count: number
    providersWithCredentialIssues: number
    providersWithStaleSync: number
    attentionAccounts?: AccountSyncAttention[]
    reconnectAccounts?: OAuthReconnectAccount[]
    syncingProviders?: string[]
    rejectedProviders?: OAuthProvider[]
    connect?: (provider: OAuthProvider) => void
  }) => void
}

type OAuthProvider = 'google' | 'microsoft'
type MailProvider = 'google' | 'microsoft' | 'imap'
type IntegrationActionStatus = 'idle' | 'running' | 'success' | 'failed'
type ImapConnectStage = 'idle' | 'auth' | 'success' | 'failed'
type ImapCredentialMode = 'add' | 'reconnect'

type ImapConnectForm = {
  account_label: string
  account_email: string
  host: string
  port: string
  secure: boolean
  username: string
  password: string
  range_mode: 'months' | 'all' | 'future'
  months_back: string
}

class ImapSetupError extends Error {}

const IMAP_SERVER_DEFAULTS = { host: '', port: '993', secure: true, username: '' }

type ImapImportPeriod = Pick<ImapConnectForm, 'range_mode' | 'months_back'>

function accountImportPeriod(account: NonNullable<IntegrationStatus['accounts']>[number]): ImapImportPeriod {
  const saved = account.mail_import_preferences
  return { range_mode: saved?.range_mode ?? 'months', months_back: String(saved?.months_back ?? 6) }
}

function validImportPeriod(period: ImapImportPeriod): boolean {
  const months = Number(period.months_back)
  return period.range_mode !== 'months' || Boolean(period.months_back.trim() && Number.isInteger(months) && months >= 1 && months <= 120)
}


/** A long address breaks before the @, not in the middle of the domain. */
function breakAtSign(address: string): ReactNode {
  const at = address.lastIndexOf('@')
  return at > 0 ? <>{address.slice(0, at)}<wbr />{address.slice(at)}</> : address
}

function TelegramBrandIcon(props: BrandIconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path stroke="none" d="M0 0h24v24H0z" fill="none" />
      <path d="M15 10l-4 4l6 6l4 -16l-18 7l4 2l2 6l3 -4" />
    </svg>
  )
}

export function IntegrationSettings({
  className,
  presentation = 'settings',
  mode = 'combined',
  canManageWorkspaceCredentials = false,
  applicationIssue,
  rejectedProviders,
  rotatedProviders,
  applicationsVisible,
  onMissingApplication,
  header,
  onAccountStatus,
}: IntegrationSettingsProps) {
  const t = useTranslations('settings.integrationsPage.integration')
  const locale = useLocale()
  const connectText = providerConnectMessages(locale)
  const timeZone = useTimeZone()
  const { toast } = useToast()
  const userId = useContext(AuthContext)?.user?.id
  const disclosureStorageKey = userId ? `sara.integration-details:${userId}` : null
  const [detailPreferences, setDetailPreferences] = useState<{
    owner: string | null; values: Record<string, boolean>
  }>({ owner: null, values: {} })
  const openDetails = detailPreferences.owner === disclosureStorageKey ? detailPreferences.values : {}
  useEffect(() => {
    if (!disclosureStorageKey) { setDetailPreferences({ owner: null, values: {} }); return }
    try {
      const stored = JSON.parse(localStorage.getItem(disclosureStorageKey) || '{}')
      const values = stored && typeof stored === 'object' && !Array.isArray(stored)
        ? Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
        : {}
      setDetailPreferences({ owner: disclosureStorageKey, values })
    } catch {
      setDetailPreferences({ owner: disclosureStorageKey, values: {} })
      console.warn('[IntegrationSettings] Could not restore view state')
    }
  }, [disclosureStorageKey])
  const rememberDetails = (key: string, open: boolean) => {
    setDetailPreferences((previous) => {
      const values = previous.owner === disclosureStorageKey ? previous.values : {}
      if (values[key] === open) return previous
      const next = { ...values, [key]: open }
      if (disclosureStorageKey) {
        try { localStorage.setItem(disclosureStorageKey, JSON.stringify(next)) }
        catch { console.warn('[IntegrationSettings] Could not save view state') }
      }
      return { owner: disclosureStorageKey, values: next }
    })
  }
  const integrationsApiBase = '/api/integrations'
  const showPersonalConnections = mode !== 'workspace'
  const showWorkspaceCredentials = mode !== 'account'
  const compactAccountList = mode !== 'workspace'
  const roleScope = userId ? `${userId}:${getActiveWorkspaceId(userId) ?? ''}` : null
  const [identitySnapshot, setIdentitySnapshot] = useState<{ scope: string; identity: OwnIdentity } | null>(null)
  const [rolesLoading, setRolesLoading] = useState(true)
  const [rolesReload, setRolesReload] = useState(0)
  const [roleSaving, setRoleSaving] = useState<string | null>(null)
  const [roleError, setRoleError] = useState<{ scope: string; address: string | null; message: string } | null>(null)
  const roleRequest = useRef(0)
  const mailboxIdentity = identitySnapshot?.scope === roleScope ? identitySnapshot.identity : null
  useEffect(() => {
    const onWorkspaceChange = () => {
      roleRequest.current += 1
      setIdentitySnapshot(null)
      setRoleError(null)
      setRoleSaving(null)
      setRolesReload((value) => value + 1)
    }
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, onWorkspaceChange)
    return () => window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, onWorkspaceChange)
  }, [])
  useEffect(() => {
    const request = ++roleRequest.current
    let cancelled = false
    if (!roleScope || !showPersonalConnections) { setRolesLoading(false); return }
    setRolesLoading(true)
    setRoleError(null)
    void getOwnIdentity().then((identity) => {
      if (!cancelled && request === roleRequest.current) setIdentitySnapshot({ scope: roleScope, identity })
    }).catch(() => {
      if (!cancelled && request === roleRequest.current) {
        setRoleError({ scope: roleScope, address: null, message: t('addressRole.readFailed') })
      }
    }).finally(() => {
      if (!cancelled && request === roleRequest.current) setRolesLoading(false)
    })
    return () => { cancelled = true }
  }, [roleScope, rolesReload, showPersonalConnections, t])
  const changeAddressRole = async (address: string, role: MailboxAddressRoleValue) => {
    if (!roleScope || roleSaving) return
    const request = ++roleRequest.current
    setRoleSaving(address)
    setRoleError(null)
    try {
      const identity = await setOwnIdentityEntry({ kind: 'address', value: address, state: role })
      if (request === roleRequest.current) setIdentitySnapshot({ scope: roleScope, identity })
    } catch {
      if (request === roleRequest.current) {
        setRoleError({ scope: roleScope, address, message: t('addressRole.saveFailed') })
      }
    } finally {
      if (request === roleRequest.current) setRoleSaving(null)
    }
  }
  const renderAddressRole = (address: string | null, busy: boolean, inline = false) => {
    if (!address) return null
    const normalized = address.trim().toLowerCase()
    const role: MailboxAddressRoleValue | null = mailboxIdentity?.test_sender_addresses?.includes(normalized)
      ? 'test_sender'
      : mailboxIdentity?.addresses.some((entry) => entry.address.toLowerCase() === normalized)
        ? 'own' : null
    return <MailboxAddressRole address={address} role={role} loading={rolesLoading} inline={inline}
      saving={roleSaving === normalized} disabled={busy || Boolean(roleSaving) || mailboxIdentity?.address_scope !== 'viewer'}
      error={roleError?.scope === roleScope && (!roleError.address || roleError.address === normalized) ? roleError.message : null}
      onChange={(next) => void changeAddressRole(normalized, next)}
      onRetry={() => setRolesReload((value) => value + 1)} />
  }
  const formatTimestamp = (value: string) => formatSyncTimestamp(value, locale, timeZone)
  const formatAccountSync = (lastSyncAt?: string | null, account?: AccountSyncFacts) => {
    const progress = account && currentAccountImport(account)
    if (progress) return formatMailImportProgress({ ...progress, status: null, finished_at: null }, (key, values) => t(`compact.${key}`, values))
    if (!lastSyncAt || !Number.isFinite(Date.parse(lastSyncAt)))
      return t('compact.syncTimeUnavailable')
    const sync = formatAccountSyncTime(lastSyncAt, locale, timeZone)!
    return t(sync.stale ? 'compact.lastSyncStale' : 'compact.syncedAgo', { date: sync.text })
  }
  const [statuses, setStatuses] = useState<Record<string, IntegrationStatus>>({})
  const [syncHealthSnapshot, setSyncHealthSnapshot] = useState<{
    scope: string | null; data: SyncHealthResponse | null
  } | null>(null)
  const syncHealth = syncHealthSnapshot?.scope === roleScope ? syncHealthSnapshot.data : null
  const productHealthForAccount = (accountId: string): SyncHealthProduct[] | null => {
    const products = syncHealth?.accounts.find((account) => account.integration_account_id === accountId)?.products
    if (!products || products.some((product) => !product.health)) return null
    return products.filter((product) => product.health?.enabled || product.run_id !== null)
  }
  const productIssue = (products: SyncHealthProduct[] | null): SyncHealthProduct | undefined => {
    const priority = { sign_in_needed: 0, broken: 1, provider_slow: 2, behind: 3, ok: 4 }
    return products?.filter((product) => product.health?.enabled && product.health.state !== 'ok')
      .sort((a, b) => priority[a.health!.state] - priority[b.health!.state])[0]
  }
  const productStatusText = (product: SyncHealthProduct): string => {
    const health = product.health!
    const when = health.since ?? health.last_success_at
    const text = when
      ? t(`syncInfo.productStates.${health.state}`, { date: formatTimestamp(when) })
      : t(`syncInfo.undated.${health.state}`)
    const state = health.error_code ? t('syncInfo.productError', { state: text, code: health.error_code }) : text
    return health.enabled ? state : t('syncInfo.productDisabled', { state })
  }
  const statusRequestGeneration = useRef(0)
  const [pendingImapImports, setPendingImapImports] = useState<Record<string, string | null>>({})
  const [imapImportPeriods, setImapImportPeriods] = useState<Record<string, ImapImportPeriod>>({})
  const hasActiveMailImport = Object.keys(pendingImapImports).length > 0 || Object.values(statuses).some((status) =>
    status.accounts?.some((account) => account?.mail_import && !account.mail_import.finished_at)
  )
  const [statusRequestAvailable, setStatusRequestAvailable] = useState(true)
  const [loading, setLoading] = useState(true)
  const [actionError, setActionError] = useState<string | null>(null)
  // A refresh used to report nothing at all — not success, not a non-ok response,
  // not a thrown error. `refreshing` drives the button state; `refreshOutcome` is only set for a
  // user-initiated refresh, so the initial page load stays quiet.
  // These screens act on a tenant and never named it.
  const [workspaceScope, setWorkspaceScope] = useState<{
    id?: string | null
    name?: string | null
  } | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshOutcome, setRefreshOutcome] = useState<IntegrationRefreshOutcome | null>(null)
  const [syncing, setSyncing] = useState<Record<string, boolean>>({})
  const [telegramStatus, setTelegramStatus] = useState<TelegramStatus | null>(null)
  const [telegramStatusAvailable, setTelegramStatusAvailable] = useState(false)
  const [savingTelegram, setSavingTelegram] = useState(false)
  const [telegramForm, setTelegramForm] = useState({
    enabled: true,
    bot_token: '',
    webhook_secret: '',
  })
  const [oauthConfigs, setOauthConfigs] = useState<
    Record<OAuthProvider, OAuthClientConfigSnapshot | null>
  >({
    google: null,
    microsoft: null,
  })
  const [lastActionState, setLastActionState] = useState<{
    status: IntegrationActionStatus
    summary: string | null
    runId: string | null
    startedAt: string | null
    finishedAt: string | null
    diagnostics: Record<string, unknown> | null
  }>({
    status: 'idle',
    summary: null,
    runId: null,
    startedAt: null,
    finishedAt: null,
    diagnostics: null,
  })
  const [savingImap, setSavingImap] = useState(false)
  const [archivePanelOpen, setArchivePanelOpen] = useState(false)
  const [providerPanel, setProviderPanel] = useState<{ scope: string; provider: 'icloud' | 'other'; email?: string; mailboxId?: string; onlyCalendar?: boolean } | null>(null)
  const [providerImport, setProviderImport] = useState<ImapImportPeriod>({ range_mode: 'months', months_back: '6' })
  const [davDisconnect, setDavDisconnect] = useState<{ account: DavAccount; part: DavPart } | null>(null)
  const [davStatus, setDavStatus] = useState<{ scope: string | null; accounts: DavAccount[] | null }>()
  const davAccounts = davStatus?.scope === roleScope ? davStatus?.accounts : undefined
  const [invitations, setInvitations] = useState<{ scope: string; account: string; data?: InvitationList; failed?: boolean }>()
  async function loadInvitations(account: string) {
    if (!roleScope) return
    const source = { scope: roleScope, account }
    setInvitations(source)
    try {
      const result = await fetch(`${integrationsApiBase}/imap/accounts/${account}/invitations`,
        { headers: await getAuthHeaders(), cache: 'no-store' })
      if (!result.ok) throw new Error()
      setInvitations({ ...source, data: await result.json() })
    } catch { setInvitations({ ...source, failed: true }) }
  }
  const openProviderPanel = (provider: 'icloud' | 'other', account?: { email?: string; mailboxId?: string; onlyCalendar?: boolean }) => {
    if (!roleScope) return
    setProviderImport({ range_mode: 'months', months_back: '6' })
    setProviderPanel({ scope: roleScope, provider, ...account })
  }
  async function disconnectDav(account: DavAccount, part: DavPart) {
    try {
      const result = await fetch(`${integrationsApiBase}/caldav/accounts/${account.account_id}?part=${part}`,
        { method: 'DELETE', headers: await getAuthHeaders() })
      if (!result.ok) throw new Error()
    } catch { toast({ variant: 'destructive', title: t('dav.failedDisconnect') }) }
    await fetchStatuses()
  }
  const [imapPanelOpen, setImapPanelOpen] = useState(false)
  const [imapCredentialMode, setImapCredentialMode] = useState<ImapCredentialMode>('add')
  const [imapReconnectAccountId, setImapReconnectAccountId] = useState<string | null>(null)
  const [oauthAccountActions, setOauthAccountActions] = useState<Record<string, string | null>>({})
  const [imapAccountActions, setImapAccountActions] = useState<Record<string, string | null>>({})
  const [imapConnectStage, setImapConnectStage] = useState<ImapConnectStage>('idle')
  const [imapForm, setImapForm] = useState<ImapConnectForm>({
    account_label: '',
    account_email: '',
    ...IMAP_SERVER_DEFAULTS,
    password: '',
    range_mode: 'months',
    months_back: '6',
  })

  const [imapSetup, setImapSetup] = useState<{
    email: string; scope: string; proposal: MailSetupDiscoveryResponse
  } | null>(null)
  const [imapSetupLoading, setImapSetupLoading] = useState(false)
  const imapSetupRequest = useRef(0)
  const imapSetupAbort = useRef<AbortController | null>(null)
  const imapPanelScope = useRef<string | null>(null)
  const imapEditedFields = useRef(new Set<keyof ImapConnectForm>())
  const imapAutomaticFields = useRef<Partial<ImapConnectForm>>({})
  const imapProfile = imapSetup?.email === imapForm.account_email.trim() && imapSetup.scope === roleScope &&
    imapSetup.proposal.source === 'profile' ? imapSetup.proposal : null
  const imapOAuthProvider = imapCredentialMode === 'add' && imapProfile?.status === 'oauth'
    ? imapProfile.oauth_provider : null
  const imapPasswordHint = imapProfile?.password_hint

  const resetImapSetup = () => {
    imapSetupRequest.current++
    imapSetupAbort.current?.abort()
    setImapSetup(null)
    setImapSetupLoading(false)
    imapEditedFields.current.clear()
    imapAutomaticFields.current = {}
  }

  const changeImapField = <K extends keyof ImapConnectForm>(field: K, value: ImapConnectForm[K]) => {
    if (field === 'account_email') {
      imapSetupRequest.current++
      imapSetupAbort.current?.abort()
      setImapSetup(null)
      setImapSetupLoading(false)
      setImapConnectStage('idle')
      const automatic = imapAutomaticFields.current
      imapAutomaticFields.current = {}
      setImapForm((previous) => {
        const next = { ...previous, account_email: String(value), password: '' }
        const defaults: Partial<ImapConnectForm> = { ...IMAP_SERVER_DEFAULTS, account_label: '' }
        for (const key of Object.keys(automatic) as Array<keyof ImapConnectForm>) {
          if (!imapEditedFields.current.has(key) && previous[key] === automatic[key])
            Object.assign(next, { [key]: defaults[key] })
        }
        return next
      })
      return
    }
    if (field !== 'password') imapEditedFields.current.add(field)
    setImapForm((previous) => ({ ...previous, [field]: value }))
  }

  useEffect(() => {
    const request = ++imapSetupRequest.current
    imapSetupAbort.current?.abort()
    setImapSetup(null)
    setImapSetupLoading(false)
    if (!imapPanelOpen) return
    if (!roleScope || imapPanelScope.current !== roleScope) {
      setImapPanelOpen(false)
      setImapForm((previous) => ({ ...previous, password: '' }))
      return
    }
    const input = mailSetupDiscoveryRequestSchema.safeParse({ email: imapForm.account_email })
    if (!input.success) return
    const controller = new AbortController()
    imapSetupAbort.current = controller
    setImapSetupLoading(true)
    const current = () => request === imapSetupRequest.current && !controller.signal.aborted
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const headers = await getAuthHeaders()
          if (!current()) return
          const response = await fetch(`${integrationsApiBase}/imap/discover`, {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, signal: controller.signal, cache: 'no-store',
            // Deliberately only the shared address DTO, never the credential form.
            body: JSON.stringify(input.data),
          })
          const body: unknown = await response.json().catch(() => null)
          if (!current()) return
          if (!response.ok) {
            const error = mailSetupDiscoveryErrorSchema.safeParse(body)
            const key = error.success && error.data.code === 'MAIL_DISCOVERY_BUSY' ? 'discoveryBusy'
              : error.success && error.data.code === 'MAIL_DISCOVERY_INVALID_INPUT' ? 'discoveryInvalid' : 'discoveryFailed'
            throw new ImapSetupError(t(`imap.setup.${key}`))
          }
          const proposal = mailSetupDiscoveryResponseSchema.parse(body)
          setImapSetup({ email: input.data.email, scope: roleScope, proposal })
          if (proposal.source === 'profile' && proposal.status === 'oauth')
            setImapForm((previous) => ({ ...previous, password: '' }))
          // Prefill from a ready proposal (data profile, autoconfig or SRV). Nothing is saved: the user still confirms.
          if (proposal.status !== 'ready' || !proposal.imap) return
          const automatic = { ...proposal.imap, port: String(proposal.imap.port), account_label: input.data.email }
          imapAutomaticFields.current = automatic
          setImapForm((previous) => {
            const next = { ...previous }
            for (const key of ['host', 'port', 'secure', 'username'] as const)
              if (!imapEditedFields.current.has(key)) Object.assign(next, { [key]: automatic[key] })
            if (!previous.account_label.trim() && !imapEditedFields.current.has('account_label')) {
              next.account_label = input.data.email
            }
            return next
          })
        } catch (error) {
          if (current()) toast({ variant: 'destructive', title: error instanceof ImapSetupError ? error.message : t('imap.setup.discoveryFailed') })
        } finally {
          if (current()) setImapSetupLoading(false)
        }
      })()
    }, 400)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [imapPanelOpen, imapForm.account_email, roleScope, t])

  const parseImapSetupError = async (response: Response): Promise<string> => {
    const parsed = mailSetupConnectionErrorSchema.safeParse(await response.json().catch(() => null))
    if (!parsed.success) return t('imap.errors.connect')
    const { code, kind } = parsed.data
    const policy: Partial<Record<MailSetupConnectionError['code'], string>> = {
      MAIL_SERVER_INVALID_HOST: 'invalidHost', MAIL_SERVER_INTERNAL_ADDRESS: 'internalAddress',
      MAIL_SERVER_PORT_NOT_ALLOWED: 'portNotAllowed', MAIL_SERVER_TLS_REQUIRED: 'tlsRequired',
      MAIL_SERVER_STARTTLS_REQUIRED: 'starttlsRequired', MAIL_SERVER_STARTTLS_UNSUPPORTED: 'starttlsUnsupported',
    }
    if (policy[code]) return t(`imap.errors.${policy[code]}`)
    const key = kind === 'authentication' && imapPasswordHint?.kind === 'app_password' ? 'appPassword' : kind
    return t(`imap.setup.errors.${key}`)
  }

  const parseProviderError = async (response: Response, fallback: string): Promise<string> => {
    const text = await response.text().catch(() => '')
    if (!text) return fallback
    try {
      const parsed = JSON.parse(text)
      switch (parsed?.error) {
        case 'MAIL_SERVER_INVALID_HOST': return t('imap.errors.invalidHost')
        case 'MAIL_SERVER_INTERNAL_ADDRESS': return t('imap.errors.internalAddress')
        case 'MAIL_SERVER_PORT_NOT_ALLOWED': return t('imap.errors.portNotAllowed')
        case 'MAIL_SERVER_TLS_REQUIRED': return t('imap.errors.tlsRequired')
        case 'MAIL_SERVER_STARTTLS_REQUIRED': return t('imap.errors.starttlsRequired')
        case 'MAIL_SERVER_STARTTLS_UNSUPPORTED': return t('imap.errors.starttlsUnsupported')
      }
    } catch {
      return fallback
    }
    return fallback
  }

  const resetImapForm = () => {
    resetImapSetup()
    setImapForm({
      account_label: '',
      account_email: '',
      ...IMAP_SERVER_DEFAULTS,
      password: '',
      range_mode: 'months',
      months_back: '6',
    })
  }

  const openReconnectImapPanel = (account: NonNullable<IntegrationStatus['accounts']>[number]) => {
    resetImapSetup()
    imapPanelScope.current = roleScope
    imapEditedFields.current = new Set<keyof ImapConnectForm>(['account_label', 'host', 'port', 'secure', 'username'])
    setImapCredentialMode('reconnect')
    setImapReconnectAccountId(account.id)
    setImapConnectStage('idle')
    setImapForm({
      account_label: account.label || account.email || '',
      account_email: account.email || '',
      host: account.host || '',
      port: account.port ? String(account.port) : '993',
      secure: account.secure !== false,
      username: account.username || account.email || '',
      password: '',
      ...accountImportPeriod(account),
    })
    setImapPanelOpen(true)
  }

  const renderImportPeriod = (id: string, value: ImapImportPeriod, change: (period: ImapImportPeriod) => void, disabled: boolean, size: 'sm' | 'md' = 'sm') => (
    <div className={accountStyles.line}>
      <div className={cn(accountStyles.field, accountStyles.selectField)}>
        <Label htmlFor={`${id}-range`}>{t('imap.importPeriod')}</Label>
        <Select
          value={value.range_mode}
          disabled={disabled}
          onValueChange={(mode) => change({ ...value, range_mode: mode as ImapImportPeriod['range_mode'] })}
        >
          <SelectTrigger id={`${id}-range`} size={size} fill>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="months">{t('imap.importPeriodMonths')}</SelectItem>
            <SelectItem value="all">{t('imap.importPeriodAll')}</SelectItem>
            <SelectItem value="future">{t('imap.importPeriodFuture')}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {value.range_mode === 'months' ? <div className={cn(accountStyles.field, accountStyles.numberField)}>
        <Label htmlFor={`${id}-months`}>{t('imap.months')}</Label>
        <Input id={`${id}-months`} type="number" inputMode="numeric" min={1} max={120} step={1} size={size}
          value={value.months_back} disabled={disabled} invalid={!validImportPeriod(value)}
          onChange={(event) => change({ ...value, months_back: event.target.value })} />
      </div> : null}
    </div>
  )

  useEffect(() => {
    void fetchStatuses()
    const refresh = () => { void fetchStatuses() }
    const restore = (event: PageTransitionEvent) => { if (event.persisted) refresh() }
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', restore)
    return () => {
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', restore)
      statusRequestGeneration.current += 1
    }
  }, [roleScope])

  useEffect(() => {
    // Match the import page's refresh cadence while a real manual import is active.
    const interval = setInterval(() => {
      void fetchStatuses()
    }, hasActiveMailImport ? 5000 : 30000)
    return () => clearInterval(interval)
  }, [hasActiveMailImport, roleScope])

  useEffect(() => {
    const accounts = statuses.imap?.accounts ?? []
    setPendingImapImports((previous) => {
      const next = { ...previous }
      let changed = false
      for (const [accountId, previousRun] of Object.entries(previous)) {
        const run = accounts.find((account) => account.id === accountId)?.mail_import
        if (run && run.id !== previousRun) { delete next[accountId]; changed = true }
      }
      return changed ? next : previous
    })
  }, [statuses])

  const fetchStatuses = async (options?: { userInitiated?: boolean }) => {
    const generation = ++statusRequestGeneration.current
    const userInitiated = options?.userInitiated === true
    let accountStatusOk: boolean | null = null
    let telegramStatusOk: boolean | null = showWorkspaceCredentials ? false : null
    if (userInitiated) {
      setRefreshing(true)
      setRefreshOutcome(null)
    }
    if (showWorkspaceCredentials) setTelegramStatusAvailable(false)
    try {
      const headers = await getAuthHeaders()
      const [statusRes, telegramRes, googleOAuth, microsoftOAuth, productHealth, dav] = await Promise.all([
        showPersonalConnections
          ? fetch(`${integrationsApiBase}/status`, { headers, cache: 'no-store' })
          : Promise.resolve(null),
        showWorkspaceCredentials
          ? fetch(`${integrationsApiBase}/telegram/status`, { headers })
          : Promise.resolve(null),
        showWorkspaceCredentials
          ? getOAuthClientConfig('google').catch(() => null)
          : Promise.resolve(null),
        showWorkspaceCredentials
          ? getOAuthClientConfig('microsoft').catch(() => null)
          : Promise.resolve(null),
        showPersonalConnections ? getSyncHealth().catch(() => null) : Promise.resolve(null),
        showPersonalConnections ? fetch(`${integrationsApiBase}/caldav/status`, { headers, cache: 'no-store' })
          .then(async response => response.ok ? (await response.json()).accounts ?? null : null)
          .catch(() => null) : null,
      ])
      accountStatusOk = statusRes ? false : null

      if (generation !== statusRequestGeneration.current) return
      setDavStatus({ scope: roleScope, accounts: dav })
      setSyncHealthSnapshot({ scope: roleScope, data: productHealth })
      if (statusRes?.ok) {
        const data = await statusRes.json()
        if (generation !== statusRequestGeneration.current) return
        const integrations = data?.integrations
        if (!integrations || typeof integrations !== 'object' || Array.isArray(integrations)) {
          accountStatusOk = false
          setStatusRequestAvailable(false)
          if (showPersonalConnections) {
            onAccountStatus?.({
              state: 'unavailable',
              count: 0,
              providersWithCredentialIssues: 0,
              providersWithStaleSync: 0,
            })
          }
          setStatuses({})
        } else {
          accountStatusOk = true
          setStatusRequestAvailable(true)
          setStatuses(integrations)
        }
      } else if (showPersonalConnections) {
        setStatusRequestAvailable(false)
        onAccountStatus?.({
          state: 'unavailable',
          count: 0,
          providersWithCredentialIssues: 0,
          providersWithStaleSync: 0,
        })
      }

      if (telegramRes?.ok) {
        const telegramData: unknown = await telegramRes.json()
        if (
          telegramData &&
          typeof telegramData === 'object' &&
          !Array.isArray(telegramData) &&
          typeof (telegramData as TelegramStatus).configured === 'boolean'
        ) {
          const telegram = telegramData as TelegramStatus
          setTelegramStatus(telegram)
          setTelegramStatusAvailable(true)
          telegramStatusOk = true
          setTelegramForm((prev) => ({
            ...prev,
            enabled: telegram.enabled,
          }))
        } else {
          setTelegramStatus(null)
          setTelegramStatusAvailable(false)
          telegramStatusOk = false
        }
      } else if (showWorkspaceCredentials) {
        setTelegramStatus(null)
        setTelegramStatusAvailable(false)
        telegramStatusOk = false
      }

      setOauthConfigs({
        google: googleOAuth,
        microsoft: microsoftOAuth,
      })

      // Personal rows are complete once their status arrives; workspace context is secondary.
      if (compactAccountList) setLoading(false)

      // Which workspace these settings act on. Failure is silent by design: it
      // degrades to "workspace not identified", which the label states explicitly rather than
      // rendering blank, and it must never take the settings screen down with it.
      try {
        const meResponse = await fetch(`${integrationsApiBase.replace('/integrations', '')}/me`, {
          headers,
          cache: 'no-store',
        })
        if (meResponse.ok) {
          const me = await meResponse.json()
          setWorkspaceScope(me?.current_tenant ?? null)
        }
      } catch {
        // Leave the scope unknown; the label says so.
      }

      if (userInitiated) {
        // A non-ok response is a failure, not a no-op. Previously `if (statusRes?.ok)` simply
        // skipped, leaving stale values on screen that read as a fresh answer.
        setRefreshOutcome(
          summariseIntegrationRefresh(
            [
              { label: t('refresh.sources.accounts'), ok: accountStatusOk },
              { label: t('syncInfo.productHealthLabel'), ok: showPersonalConnections ? productHealth !== null : null },
              { label: t('refresh.sources.telegram'), ok: telegramStatusOk },
              {
                label: t('refresh.sources.googleOAuth'),
                ok: showWorkspaceCredentials ? googleOAuth !== null : null,
              },
              {
                label: t('refresh.sources.microsoftOAuth'),
                ok: showWorkspaceCredentials ? microsoftOAuth !== null : null,
              },
            ],
            undefined,
            {
              failed: (detail, failedSources) =>
                t('refresh.failed', {
                  detail,
                  sources: failedSources.join(', ') || t('refresh.unknownSource'),
                }),
              none: () => t('refresh.none'),
              refreshed: () => t('refresh.refreshed'),
              allFailed: (failedSources) =>
                t('refresh.allFailed', {
                  sources: failedSources.join(', ') || t('refresh.unknownSource'),
                }),
              partial: (failedSources) =>
                t('refresh.partial', { sources: failedSources.join(', ') }),
            }
          )
        )
      }
    } catch (error) {
      if (generation !== statusRequestGeneration.current) return
      setSyncHealthSnapshot({ scope: roleScope, data: null })
      console.error('Failed to fetch integration statuses:', error)
      if (showPersonalConnections) {
        setStatusRequestAvailable(false)
        onAccountStatus?.({
          state: 'unavailable',
          count: 0,
          providersWithCredentialIssues: 0,
          providersWithStaleSync: 0,
        })
      }
      if (userInitiated) {
        setRefreshOutcome(
          summariseIntegrationRefresh([], error, {
            failed: (_, failedSources) =>
              t('refresh.failed', {
                detail: t('compact.statusUnavailable'),
                sources: failedSources.join(', ') || t('refresh.unknownSource'),
              }),
            none: () => t('refresh.none'),
            refreshed: () => t('refresh.refreshed'),
            allFailed: (failedSources) =>
              t('refresh.allFailed', {
                sources: failedSources.join(', ') || t('refresh.unknownSource'),
              }),
            partial: (failedSources) => t('refresh.partial', { sources: failedSources.join(', ') }),
          })
        )
      }
    } finally {
      if (generation === statusRequestGeneration.current) {
        setLoading(false)
        if (userInitiated) setRefreshing(false)
      }
    }
  }

  const connectionResultUrl = (provider: OAuthProvider) =>
    `${window.location.origin}/settings/integrations?success=${provider}_connected#connection-result`

  const handleConnect = async (provider: 'google' | 'microsoft') => {
    setActionError(null)
    try {
      const headers = await getAuthHeaders()
      const redirect = connectionResultUrl(provider)
      const params = new URLSearchParams({ redirect })
      const response = await fetch(`${integrationsApiBase}/${provider}/auth?${params.toString()}`, {
        headers,
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        if (payload?.code === 'OAUTH_APPLICATION_MISSING' && onMissingApplication) {
          onMissingApplication(provider)
          return
        }
        throw new Error()
      }
      const payload = await response.json()
      const url = payload?.url || payload?.authUrl
      if (!url) throw new Error(t('errors.oauthInitiate', { provider }))
      window.location.assign(url)
    } catch {
      setActionError(t('errors.oauthInitiate', { provider: t(`compact.providers.${provider}`) }))
    }
  }

  const handleOAuthAccountReconnect = async (
    provider: OAuthProvider,
    account: NonNullable<IntegrationStatus['accounts']>[number]
  ) => {
    setOauthAccountActions((prev) => ({ ...prev, [account.id]: 'reconnect' }))
    setActionError(null)
    try {
      const redirect = connectionResultUrl(provider)
      const url = await initiateOAuthReconnect(provider, account.id, redirect)
      window.location.assign(url)
    } catch (error) {
      if ((error as { code?: string })?.code === 'OAUTH_APPLICATION_MISSING' && onMissingApplication) {
        onMissingApplication(provider)
      } else {
        setActionError(t('errors.accountReconnect', { provider: t(`compact.providers.${provider}`) }))
      }
      setOauthAccountActions((prev) => ({ ...prev, [account.id]: null }))
    }
  }

  const handleOAuthAccountSettings = async (
    provider: OAuthProvider,
    accountId: string,
    patch: {
      is_primary?: boolean
      auto_sync_products?: Array<'calendar' | 'contacts' | 'email'>
    },
    action: string
  ) => {
    setOauthAccountActions((prev) => ({ ...prev, [accountId]: action }))
    setActionError(null)
    const runId = `local-${provider}-${action}-${Date.now()}`
    setLastActionState({
      status: 'running',
      summary: t('actions.updatingAccount', { provider }),
      runId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      diagnostics: { provider, action, account_id: accountId },
    })
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${integrationsApiBase}/${provider}/accounts/${accountId}/settings`,
        {
          method: 'PATCH',
          headers,
          body: JSON.stringify(patch),
        }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(
          `${t('errors.accountUpdate', { provider })}: ${payload?.error || response.statusText}`
        )
      }
      await fetchStatuses()
      setLastActionState({
        status: 'success',
        summary: t('actions.accountUpdated', { provider }),
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider, action, account_id: accountId },
      })
    } catch (error) {
      const message =
        t('errors.accountUpdate', { provider: t(`compact.providers.${provider}`) })
      setActionError(message)
      setLastActionState({
        status: 'failed',
        summary: message,
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider, action, account_id: accountId },
      })
    } finally {
      setOauthAccountActions((prev) => ({ ...prev, [accountId]: null }))
    }
  }

  const handleGoogleAccountRestart = async (accountId: string) => {
    setOauthAccountActions((prev) => ({ ...prev, [accountId]: 'restart' }))
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${integrationsApiBase}/google/accounts/${accountId}/restart`,
        { method: 'POST', headers }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        toast({
          title: t(
            payload?.error === 'SYNC_BUSY' ? 'errors.accountRestartBusy' : 'errors.accountRestart'
          ),
          variant: 'destructive',
        })
        return
      }
      await fetchStatuses()
      toast({ title: t('actions.accountRestartScheduled') })
    } catch {
      toast({ title: t('errors.accountRestart'), variant: 'destructive' })
    } finally {
      setOauthAccountActions((prev) => ({ ...prev, [accountId]: null }))
    }
  }

  const handleDisconnectOAuthAccount = async (
    provider: OAuthProvider,
    account: NonNullable<IntegrationStatus['accounts']>[number]
  ) => {
    setOauthAccountActions((prev) => ({ ...prev, [account.id]: 'disconnect' }))
    setActionError(null)
    const runId = `local-${provider}-disconnect-account-${Date.now()}`
    setLastActionState({
      status: 'running',
      summary: t('actions.disconnectingAccount', { provider }),
      runId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      diagnostics: { provider, action: 'disconnect_account', account_id: account.id },
    })
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${integrationsApiBase}/${provider}/accounts/${account.id}`, {
        method: 'DELETE',
        headers,
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(
          `${t('errors.accountDisconnect', { provider })}: ${payload?.error || response.statusText}`
        )
      }
      await fetchStatuses()
      setLastActionState({
        status: 'success',
        summary: t('actions.accountDisconnected', { provider }),
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider, action: 'disconnect_account', account_id: account.id },
      })
      void offerMailRemoval(account)
    } catch (error) {
      const message =
        t('errors.accountDisconnect', { provider: t(`compact.providers.${provider}`) })
      setActionError(message)
      setLastActionState({
        status: 'failed',
        summary: message,
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider, action: 'disconnect_account', account_id: account.id },
      })
    } finally {
      setOauthAccountActions((prev) => ({ ...prev, [account.id]: null }))
    }
  }

  const handleManualSync = async (provider: MailProvider, accountId?: string) => {
    setSyncing((prev) => ({ ...prev, [provider]: true }))
    const runId = `local-${provider}-sync-${Date.now()}`
    setLastActionState({
      status: 'running',
      summary: t('actions.syncingProvider', { provider }),
      runId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      diagnostics: { provider, action: 'manual_sync' },
    })
    try {
      const profile = await getIntegrationSyncProfile(provider)
      const products =
        profile.periodic_sync_products.length > 0
          ? profile.periodic_sync_products
          : profile.initial_sync_products
      const { type, options } = buildSyncRequestFromProfile(profile, {
        products,
      })
      const result = await syncIntegration(provider, type, {
        ...options,
        ...(accountId
          ? { account_scope: 'selected' as const, selected_account_id: accountId }
          : {}),
      })
      if (!result.success) {
        throw new Error(result.message || t('errors.providerSync', { provider }))
      }
      await fetchStatuses()
      if (compactAccountList) toast({ title: t('actions.providerSynced', { provider: t(`compact.providers.${provider}`) }) })
      setLastActionState({
        status: 'success',
        summary: t('actions.providerSynced', { provider: t(`compact.providers.${provider}`) }),
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider, action: 'manual_sync' },
      })
    } catch (error) {
      console.error(`Failed to sync ${provider}:`, error)
      await fetchStatuses().catch(() => undefined)
      const message =
        t('errors.providerSync', { provider: t(`compact.providers.${provider}`) })
      setActionError(message)
      setLastActionState({
        status: 'failed',
        summary: message,
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider, action: 'manual_sync' },
      })
    } finally {
      setSyncing((prev) => ({ ...prev, [provider]: false }))
    }
  }

  const handleSaveTelegram = async () => {
    setSavingTelegram(true)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${integrationsApiBase}/telegram/settings`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          enabled: telegramForm.enabled,
          bot_token: telegramForm.bot_token || undefined,
          webhook_secret: telegramForm.webhook_secret || undefined,
        }),
      })
      if (!response.ok) {
        throw new Error(await parseProviderError(response, t('telegram.errors.save')))
      }
      setTelegramForm((prev) => ({ ...prev, bot_token: '', webhook_secret: '' }))
      await fetchStatuses()
      setActionError(null)
    } catch (error) {
      setActionError(t('telegram.errors.save'))
    } finally {
      setSavingTelegram(false)
    }
  }

  const handleDisconnectTelegram = async () => {
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${integrationsApiBase}/telegram`, {
        method: 'DELETE',
        headers,
      })
      if (response.ok) await fetchStatuses()
    } catch (error) {
      console.error('Failed to disconnect Telegram:', error)
    }
  }

  const handleConnectImap = async () => {
    if (savingImap || imapSetupLoading || imapOAuthProvider) return
    const reconnecting = imapCredentialMode === 'reconnect' && Boolean(imapReconnectAccountId)
    setSavingImap(true)
    setImapConnectStage('auth')
    setActionError(null)
    const runId = `local-imap-${reconnecting ? 'reconnect' : 'connect'}-${Date.now()}`
    setLastActionState({
      status: 'running',
      summary: t(reconnecting ? 'imap.progress.reconnecting' : 'imap.progress.connecting'),
      runId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      diagnostics: {
        provider: 'imap',
        action: reconnecting ? 'reconnect' : 'connect',
        phase: 'credential_test',
        account_id: imapReconnectAccountId,
      },
    })
    toast({
      title: t(reconnecting ? 'imap.toast.reconnecting' : 'imap.toast.connecting'),
      description: t('imap.verificationNotice'),
    })
    try {
      const headers = await getAuthHeaders()
      // The per-account reconnect route only knows active accounts. A disconnected (revoked) mailbox
      // is connected again through /imap/connect, which reactivates the same account row by its
      // provider account id (same host/port/user), so the imported mails stay attached to it.
      const reactivatingRevoked =
        reconnecting &&
        statuses.imap?.accounts?.find((item) => item.id === imapReconnectAccountId)?.status === 'revoked'
      const endpoint = reconnecting && !reactivatingRevoked
        ? `${integrationsApiBase}/imap/accounts/${imapReconnectAccountId}/reconnect`
        : `${integrationsApiBase}/imap/connect`
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          account_label: imapForm.account_label.trim(),
          account_email: imapForm.account_email.trim() || undefined,
          host: imapForm.host.trim(),
          port: Number(imapForm.port),
          secure: imapForm.secure,
          username: imapForm.username.trim(),
          password: imapForm.password,
          email_sync_enabled: false,
          email: { range_mode: imapForm.range_mode, months_back: imapForm.range_mode === 'months' ? Number(imapForm.months_back) : null },
        }),
      })
      if (!response.ok) {
        const message = await parseImapSetupError(response)
        throw new ImapSetupError(message)
      }
      const connected = await response.json().catch(() => null)
      const folderCount = Array.isArray(connected?.folders) ? connected.folders.length : null
      const connectedAccountId = connected?.account?.id || imapReconnectAccountId
      const importFailed = connected?.import?.status === 'failed'
      if (connectedAccountId && connected?.import?.status === 'queued') {
        const previousRun = statuses.imap?.accounts?.find((account) => account.id === connectedAccountId)?.mail_import?.id ?? null
        setPendingImapImports((previous) => ({ ...previous, [connectedAccountId]: previousRun }))
      }
      if (importFailed) setActionError(t('imap.importStartFailed'))
      setImapConnectStage('success')
      setImapForm((prev) => ({ ...prev, password: '' }))
      await fetchStatuses()
      setImapPanelOpen(false)
      setLastActionState({
        status: importFailed ? 'failed' : 'success',
        summary: importFailed
          ? t('imap.importStartFailed')
          : folderCount === null
            ? t(reconnecting ? 'imap.success.reconnected' : 'imap.success.connected')
            : t(
                reconnecting ? 'imap.success.reconnectedFolders' : 'imap.success.connectedFolders',
                { count: folderCount }
              ),
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: {
          provider: 'imap',
          action: reconnecting ? 'reconnect' : 'connect',
          phase: 'connected',
          folder_count: folderCount,
          account_id: imapReconnectAccountId,
        },
      })
      toast({
        title: t(reconnecting ? 'imap.toast.reconnected' : 'imap.toast.connected'),
        description: importFailed
          ? t('imap.importStartFailed')
          : folderCount === null
            ? t('imap.success.imports')
            : t('imap.success.discoveredImports', { count: folderCount }),
        ...(importFailed ? { variant: 'destructive' as const } : {}),
      })
    } catch (error) {
      const message = error instanceof ImapSetupError ? error.message
        : error instanceof TypeError ? t('imap.setup.errors.network') : t('imap.errors.connect')
      setActionError(message)
      setImapConnectStage('failed')
      setLastActionState({
        status: 'failed',
        summary: message,
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: {
          provider: 'imap',
          action: reconnecting ? 'reconnect' : 'connect',
          phase: 'failed',
          account_id: imapReconnectAccountId,
        },
      })
      toast({
        title: t('imap.toast.failed'),
        description: message,
        variant: 'destructive',
      })
    } finally {
      setSavingImap(false)
    }
  }

  const resumeImapAccountImport = async (
    account: NonNullable<IntegrationStatus['accounts']>[number],
    continuing = true,
    period: ImapImportPeriod = accountImportPeriod(account)
  ) => {
    setImapAccountActions((previous) => ({ ...previous, [account.id]: 'resume' }))
    setActionError(null)
    try {
      await syncIntegration('imap', 'email', {
        account_scope: 'selected', selected_account_id: account.id, background: true,
        email: continuing
          ? resumeMailImportPreferences({ request_profile: account.mail_import?.request_profile })
          : { ...account.mail_import_preferences, range_mode: period.range_mode, months_back: period.range_mode === 'months' ? Number(period.months_back) : null, resume_mode: 'restart' },
      })
      setPendingImapImports((previous) => ({ ...previous, [account.id]: account.mail_import?.id ?? null }))
      toast({ title: t(continuing ? 'imap.resumeQueued' : 'imap.importQueued') })
      await fetchStatuses()
    } catch (error) {
      setActionError(t('imap.resumeFailed'))
    } finally {
      setImapAccountActions((previous) => ({ ...previous, [account.id]: '' }))
    }
  }

  const handleImapAccountSettings = async (
    accountId: string,
    payload: { is_primary?: boolean; email_sync_enabled?: boolean; email?: { range_mode: 'months' | 'all' | 'future'; months_back: number | null } },
    action: string
  ): Promise<boolean> => {
    setImapAccountActions((prev) => ({ ...prev, [accountId]: action }))
    setActionError(null)
    const runId = `local-imap-${action}-${Date.now()}`
    setLastActionState({
      status: 'running',
      summary: t(
        `imap.progress.${action === 'set_primary' ? 'settingPrimary' : action === 'enable_future_sync' ? 'enablingFutureSync' : action === 'disable_future_sync' ? 'pausingFutureSync' : 'updatingSettings'}`
      ),
      runId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      diagnostics: { provider: 'imap', action, account_id: accountId },
    })
    try {
      const response = await fetch(`${integrationsApiBase}/imap/accounts/${accountId}/settings`, {
        method: 'PATCH',
        headers: await getAuthHeaders(),
        body: JSON.stringify(payload),
      })
      if (!response.ok) {
        const message = await parseProviderError(response, t('imap.errors.update'))
        throw new Error(message)
      }
      await fetchStatuses()
      setLastActionState({
        status: 'success',
        summary: t(action === 'enable_future_sync' ? 'imap.success.syncRestarted' : 'imap.success.settingsUpdated'),
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider: 'imap', action, account_id: accountId },
      })
      return true
    } catch (error) {
      console.error('IMAP account settings update failed:', error)
      const message = t('imap.errors.update')
      setActionError(message)
      setLastActionState({
        status: 'failed',
        summary: message,
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider: 'imap', action, account_id: accountId },
      })
      return false
    } finally {
      setImapAccountActions((prev) => ({ ...prev, [accountId]: null }))
    }
  }

  const handleDisconnectImapAccount = async (
    account: NonNullable<IntegrationStatus['accounts']>[number]
  ) => {
    const label = account.email || account.label || t('common.thisMailbox')
    const accountId = account.id
    setImapAccountActions((prev) => ({ ...prev, [accountId]: 'disconnect' }))
    setActionError(null)
    const runId = `local-imap-disconnect-account-${Date.now()}`
    setLastActionState({
      status: 'running',
      summary: t('imap.progress.disconnectingMailbox', { mailbox: label }),
      runId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      diagnostics: { provider: 'imap', action: 'disconnect_account', account_id: accountId },
    })
    try {
      const response = await fetch(`${integrationsApiBase}/imap/accounts/${accountId}`, {
        method: 'DELETE',
        headers: await getAuthHeaders(),
      })
      if (!response.ok) {
        const message = await parseProviderError(response, t('imap.errors.disconnect'))
        throw new Error(message)
      }
      await fetchStatuses()
      setLastActionState({
        status: 'success',
        summary: t('imap.success.disconnected'),
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider: 'imap', action: 'disconnect_account', account_id: accountId },
      })
      void offerMailRemoval(account)
    } catch (error) {
      const message = t('imap.errors.disconnect')
      setActionError(message)
      setLastActionState({
        status: 'failed',
        summary: message,
        runId,
        startedAt: null,
        finishedAt: new Date().toISOString(),
        diagnostics: { provider: 'imap', action: 'disconnect_account', account_id: accountId },
      })
    } finally {
      setImapAccountActions((prev) => ({ ...prev, [accountId]: null }))
    }
  }

  const renderOAuthReconnectState = (
    provider: OAuthProvider, account: NonNullable<IntegrationStatus['accounts']>[number]
  ) => <>
    <InfoText label={t('oauthRejected.infoLabel')} triggerProps={{ onClick: (event) => event.stopPropagation() }}>
      <p className={accountStyles.infoText}>{t('oauthRejected.status')}</p>
    </InfoText>
    <Button variant="secondary" size="sm"
      loading={oauthAccountActions[account.id] === 'reconnect'}
      disabled={Boolean(oauthAccountActions[account.id]) ||
        (showWorkspaceCredentials && !oauthConfigs[provider]?.configured)}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void handleOAuthAccountReconnect(provider, account)
      }}>
      {t('oauthRejected.action')}
    </Button>
  </>

  type AccountRecord = NonNullable<IntegrationStatus['accounts']>[number]
  type AccountEntry = { provider: MailProvider; account: AccountRecord; status: IntegrationStatus }

  const testSenderAddresses = mailboxIdentity?.test_sender_addresses ?? null
  const [disconnectTarget, setDisconnectTarget] = useState<{
    provider: MailProvider
    account: AccountRecord
  } | null>(null)
  const [mailRemovalTarget, setMailRemovalTarget] = useState<{
    accountId: string
    label: string
    counts: AccountMailArchive | null
  } | null>(null)
  const [removingMail, setRemovingMail] = useState(false)

  const offerMailRemoval = async (account: AccountRecord) => {
    const target = { accountId: account.id, label: account.email || account.label || t('common.account'), counts: null }
    setMailRemovalTarget(target)
    try {
      const counts = await getAccountMailArchive(account.id)
      setMailRemovalTarget(previous => previous?.accountId === account.id ? { ...previous, counts } : previous)
    } catch {
      setMailRemovalTarget(previous => previous?.accountId === account.id ? null : previous)
      toast({ title: t('row.mailRemoval.countsFailed'), variant: 'destructive' })
    }
  }

  const handleRemoveAccountMail = async () => {
    const target = mailRemovalTarget
    if (!target?.counts || removingMail) return
    setRemovingMail(true)
    try {
      const { mails, attachments, threads, knowledge_units } = target.counts
      await archiveAccountMail(target.accountId, { mails, attachments, threads, knowledge_units })
      setMailRemovalTarget(null)
      await fetchStatuses()
      toast({ title: t('row.mailRemoval.completed') })
    } catch (error) {
      if (error instanceof AccountMailArchiveError && error.status === 409) {
        try {
          const counts = await getAccountMailArchive(target.accountId)
          setMailRemovalTarget(previous => previous?.accountId === target.accountId ? { ...previous, counts } : previous)
          toast({ title: t('row.mailRemoval.countsChanged') })
        } catch {
          toast({ title: t('row.mailRemoval.countsFailed'), variant: 'destructive' })
        }
      } else toast({ title: t('row.mailRemoval.failed'), variant: 'destructive' })
    } finally {
      setRemovingMail(false)
    }
  }

  const accountEntries: AccountEntry[] = (['google', 'microsoft', 'imap'] as const).flatMap(
    (provider) => {
      const status = statuses[provider]
      return status ? (status.accounts ?? []).map((account) => ({ provider, account, status })) : []
    }
  )
  const realEntries = accountEntries.filter(
    (entry) => !testAccountOrigin(entry.account, testSenderAddresses)
  )
  const testEntries = accountEntries.filter((entry) =>
    testAccountOrigin(entry.account, testSenderAddresses)
  )
  const providerStatusUnavailable = (status?: IntegrationStatus) =>
    !statusRequestAvailable ||
    status?.status_access === 'authorization_limited' ||
    status?.status_access === 'unavailable'
  // A provider whose status cannot be read gets one row so the gap is visible; it carries no account.
  const unavailableProviders = (['google', 'microsoft', 'imap'] as const).filter(
    (provider) =>
      !(statuses[provider]?.accounts?.length ?? 0) && providerStatusUnavailable(statuses[provider])
  )

  const accountState = ({ account, status }: AccountEntry): RowState => {
    const health = accountCredentialHealth(status, account)
    let state = deriveRowState({
      account,
      credentialState: health?.state ?? null,
      unavailable: providerStatusUnavailable(status),
    })
    const products = productHealthForAccount(account.id)
    const issue = productIssue(products)
    // Keep credential, pause and running-import actions; sibling success cannot hide a product failure.
    if (state.word === 'active' || state.word === 'disturbed' || state.word === 'neverSynced') {
      if (!products) state = { ...state, word: 'unavailable', tone: 'idle' }
      else if (issue?.health?.state === 'sign_in_needed') {
        state = { ...state, word: 'reconnect', tone: 'danger', action: 'reconnect', reason: 'reconnect' }
      } else if (issue) state = { ...state, word: 'disturbed', tone: 'warn', reason: 'error' }
      else if (products.some((product) => product.health?.enabled)) {
        state = { ...state, word: 'active', tone: 'ok', reason: null, currentError: false }
      }
    }
    return state
  }

  // Errors and results of actions are toasts, never text inside the page (owner rule: no inline status).
  useEffect(() => {
    if (!compactAccountList || !actionError) return
    toast({ title: t('errors.actionFailed'), description: actionError, variant: 'destructive' })
  }, [actionError])
  useEffect(() => {
    if (!compactAccountList || !refreshOutcome) return
    toast({
      title: refreshOutcome.message,
      ...(refreshOutcome.status === 'ok' ? {} : { variant: 'destructive' as const }),
    })
  }, [refreshOutcome])

  // The tab counter counts real accounts only; test accounts live under "Testdaten".
  useEffect(() => {
    if (!showPersonalConnections || !onAccountStatus || loading || !statusRequestAvailable) return
    const providers = Object.entries(statuses).map(([provider, value]) => ({
      ...(value as IntegrationStatus),
      provider,
    })) as IntegrationStatus[]
    const isReal = (account: AccountRecord) => !testAccountOrigin(account, testSenderAddresses)
    const attentionAccounts = providers.flatMap((item) => {
      if (item.provider !== 'google' && item.provider !== 'microsoft' && item.provider !== 'imap')
        return []
      const action = item.credentialHealth?.state
      const credentialAction =
        action === 'reconnect_required' || action === 'attention_required' ? action : null
      return (item.accounts ?? []).filter(isReal).flatMap((account) => {
        const attention = accountSyncAttention(
          item.provider as MailProvider,
          account,
          accountCredentialHealth(item, account)?.state === 'reconnect_required'
            ? 'reconnect_required'
            : credentialAction === 'attention_required'
              ? credentialAction
              : null
        )
        return attention ? [attention] : []
      })
    })
    const reconnectAccounts = accountEntries.flatMap((entry): OAuthReconnectAccount[] => {
      const { provider, account } = entry
      if (provider === 'imap' || account.status === 'revoked' || accountState(entry).action !== 'reconnect') return []
      return [{
        provider, id: account.id, label: account.email || account.label || t('common.account'),
        busy: Boolean(oauthAccountActions[account.id]),
        reconnect: () => void handleOAuthAccountReconnect(provider, account),
      }]
    })
    const rejectedProviders = providers.flatMap(({ provider, credentialHealth, appSecretRejected }): OAuthProvider[] =>
      (provider === 'google' || provider === 'microsoft') &&
      (appSecretRejected || credentialHealth?.code === provider + '_oauth_client_secret_invalid')
        ? [provider] : []
    )
    const syncingProviders = syncHealth?.accounts
      .filter((account) => account.products.some((product) => product.state === 'running'))
      .map((account) => account.provider)
    onAccountStatus({
      state: 'ready',
      ...(onMissingApplication ? { connect: handleConnect } : {}),
      ...(reconnectAccounts.length ? { reconnectAccounts } : {}),
      ...(rejectedProviders.length ? { rejectedProviders } : {}),
      ...(syncingProviders?.length ? { syncingProviders } : {}),
      count: providers.reduce(
        (total, item) =>
          total + (item.accounts ? item.accounts.filter(isReal).length : item.connected ? 1 : 0),
        0
      ),
      ...(attentionAccounts.length ? { attentionAccounts } : {}),
      providersWithCredentialIssues: providers.filter(
        (item) =>
          item.credentialHealth?.state === 'attention_required' ||
          item.credentialHealth?.state === 'reconnect_required'
      ).length,
      providersWithStaleSync: providers.filter((item) => {
        const syncEnabled = Object.values(item.syncEnabled ?? {}).some(Boolean)
        if (!item.connected || !syncEnabled) return false
        const lastSync = item.lastSyncAt ? new Date(item.lastSyncAt).getTime() : NaN
        return Number.isFinite(lastSync) && Date.now() - lastSync >= 24 * 60 * 60 * 1000
      }).length,
    })
  }, [statuses, mailboxIdentity, loading, statusRequestAvailable, syncHealth, oauthAccountActions])

  const providerIcon = (provider: MailProvider) =>
    provider === 'google' ? (
      <GoogleBrandIcon className={styles.brand} />
    ) : provider === 'microsoft' ? (
      <MicrosoftBrandIcon className={styles.brand} />
    ) : (
      <SaraIcon name="entity.email" size="lg" decorative />
    )

  const importSummary = (run: MailImportRun): string | null => {
    const { fetched, expected_total, upserted, skipped, current_folder } = run.counters
    if (typeof fetched !== 'number' || !Number.isFinite(fetched)) return null
    const values = {
      fetched,
      total: expected_total ?? 0,
      folder: current_folder || '…',
      upserted: upserted ?? 0,
      skipped: skipped ?? 0,
    }
    if (!run.finished_at) return t('row.info.importRunning', values)
    const date = formatTimestamp(run.finished_at)
    if (run.counters.limit_reached === true) return `${date}: ${t('compact.importLimited', values)}`
    if (run.status === 'partial' || run.status === 'error')
      return `${date}: ${t('row.info.importInterrupted', values)}`
    return `${date}: ${t(
      typeof upserted === 'number' && typeof skipped === 'number'
        ? 'row.info.importDone'
        : 'row.info.importDoneShort',
      values
    )}`
  }

  const appSecretRejected = ({ provider, account }: AccountEntry) =>
    provider !== 'imap' && account.status !== 'revoked' && rejectedProviders?.includes(provider)

  const buildAccountInfo = (entry: AccountEntry, state: RowState) => {
    const { provider, account, status } = entry
    const health = accountCredentialHealth(status, account)
    const products = productHealthForAccount(account.id)
    const issue = productIssue(products)
    const failure = account.last_heartbeat_error ?? account.last_error
    const retryAt = account.next_retry_at ?? account.next_sync_at
    const retryTime = retryAt ? new Date(retryAt).getTime() : NaN
    const stoppedAfterErrors =
      account.heartbeat_sync_enabled === false &&
      state.currentError &&
      (failure as { code?: string } | null)?.code === 'MAX_ATTEMPTS_EXCEEDED'
    const stalled =
      account.sync_health === 'overdue' || account.sync_health === 'not_scheduled'
        ? t(account.sync_health_since ? 'syncInfo.stalledSince' : 'syncInfo.stalled', {
            ...(account.sync_health_since
              ? { date: formatTimestamp(account.sync_health_since) }
              : {}),
            reason: t(`syncInfo.reasons.${account.sync_health_reason ?? 'NEXT_SYNC_MISSING'}`),
          })
        : null
    // Microsoft outage notice: three or more consecutive provider failures in the current episode.
    const failureInfo = failure as { message?: unknown; sync_failure_started_at?: unknown } | null
    const outageStart =
      provider === 'microsoft' && state.currentError && (account.processing_attempts ?? 0) >= 3 &&
      /HTTP[ :]+5\d\d|timed?\s*out|MICROSOFT_GRAPH_TRANSIENT_HTTP/i.test(String(failureInfo?.message ?? '')) &&
      typeof failureInfo?.sync_failure_started_at === 'string' &&
      Number.isFinite(Date.parse(failureInfo.sync_failure_started_at))
        ? failureInfo.sync_failure_started_at
        : null
    const reason: string | null = (() => {
      if ((applicationIssue === provider || appSecretRejected(entry)) && account.status !== 'revoked') return null
      if (issue) return t('syncInfo.productReason', { product: t(`syncInfo.products.${issue.product}`), state: productStatusText(issue) })
      if (products && (state.reason === 'error' || state.reason === 'stale' || state.reason === 'neverSynced')) return null
      switch (state.reason) {
        case 'reconnect':
          return t('syncErrorAuthentication')
        case 'attention':
          return t(provider === 'imap' ? 'imap.attentionRequired' : 'row.reason.accountError')
        case 'disconnected':
          return t(provider === 'imap' ? 'row.danger.imap' : 'row.danger.oauth')
        case 'paused':
          return stalled ?? t(stoppedAfterErrors ? 'syncInfo.stoppedAfterErrors' : 'syncInfo.off')
        case 'neverSynced':
          return t('row.reason.neverSynced')
        case 'stale':
          return t('row.reason.stale')
        case 'error':
          return (
            stalled ??
            (outageStart
              ? t('syncInfo.providerDown', {
                  time: new Intl.DateTimeFormat(locale, {
                    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
                  }).format(new Date(outageStart)),
                })
              : null) ??
            (state.currentError && Number.isFinite(retryTime)
              ? t(retryTime > Date.now() ? 'syncInfo.retryScheduled' : 'syncInfo.retryDue', {
                  date: formatTimestamp(retryAt!),
                })
              : t(state.currentError ? 'syncErrorInterrupted' : 'row.reason.noMessage'))
          )
        case 'unavailable':
          return t('compact.statusUnavailable')
        default:
          return null
      }
    })()
    const rows: Array<{ label: string; value: string }> = []
    const add = (label: string, value: string | null | undefined) => {
      if (value) rows.push({ label, value })
    }
    const secondaryName =
      account.label && account.label !== account.email ? account.label : null
    if (provider === 'imap') {
      add(
        t('row.info.server'),
        account.host
          ? `${account.host}${account.port ? `:${account.port}` : ''}, ${t(account.secure === false ? 'row.info.noTls' : 'row.info.tls')}`
          : null
      )
      if (account.username && account.username !== account.email) add(t('row.info.user'), account.username)
      add(t('row.info.access'), t('row.info.readOnly'))
    }
    add(t('row.info.name'), secondaryName)
    if (products) {
      for (const product of products) {
        if (product === issue && applicationIssue !== provider && !appSecretRejected(entry)) continue
        if ((applicationIssue === provider || appSecretRejected(entry)) && product.health?.state === 'sign_in_needed') continue
        add(t(`syncInfo.products.${product.product}`), productStatusText(product))
      }
      const thresholds = [...new Set(products.filter((product) => product.health?.enabled)
        .map((product) => product.health!.alarm_after_minutes))]
      if (thresholds.length === 1) add(t('syncInfo.productAlarmLabel'), t('syncInfo.productAlarm', { minutes: thresholds[0] }))
    } else {
      add(t('syncInfo.productHealthLabel'), t('syncInfo.productHealthUnavailable'))
    }
    add(t('row.info.lastSync'), state.lastSuccess ? formatTimestamp(state.lastSuccess) : null)
    add(
      t(account.next_retry_at ? 'row.info.nextRetry' : 'row.info.nextSync'),
      retryAt && Number.isFinite(retryTime) ? formatTimestamp(retryAt) : null
    )
    if (provider !== 'imap') {
      const last = {
        calendar: account.last_calendar_sync,
        contacts: account.last_contacts_sync,
        email: account.last_email_sync,
      } as const
      for (const kind of ['calendar', 'contacts', 'email'] as const) {
        const value = last[kind]
        if (!value) continue
        const horizon =
          kind === 'calendar' && typeof status.calendarSyncForwardMonths === 'number'
            ? `, ${t('syncKinds.calendarForwardHorizon', { months: status.calendarSyncForwardMonths })}`
            : ''
        add(t(`row.kinds.${kind}`), `${t('row.info.productLast', { date: formatTimestamp(value) })}${horizon}`)
      }
      add(t('row.info.scope'), t('row.info.scopeAccount'))
      add(t('row.info.checkedAt'), health?.checkedAt ? formatTimestamp(health.checkedAt) : null)
    } else if (account.mail_import) {
      add(t('row.info.lastImport'), importSummary(account.mail_import))
    }
    if (state.reason && state.reason !== 'unavailable' && (account.processing_attempts ?? 0) > 0) {
      add(t('row.info.attempts'), String(account.processing_attempts))
    }
    const origin = testAccountOrigin(account, testSenderAddresses)
    if (origin) add(t('row.info.origin'), t(origin === 'role' ? 'row.info.originRole' : 'row.info.originLabel'))
    return { reason, rows }
  }

  const renderAccountRow = (entry: AccountEntry) => {
    const { provider, account, status } = entry
    const isImap = provider === 'imap'
    const oauthProvider = provider as OAuthProvider
    const busy = Boolean(isImap ? imapAccountActions[account.id] : oauthAccountActions[account.id])
    const health = accountCredentialHealth(status, account)
    const state = accountState(entry)
    const fixSecret = appSecretRejected(entry) && account.status !== 'revoked'
    const needsApplication = (applicationIssue === provider && account.status !== 'revoked') || fixSecret
    const reconnectInForm = applicationsVisible && !isImap && rotatedProviders?.includes(oauthProvider) &&
      state.action === 'reconnect' && account.status !== 'revoked'
    const isTest = testAccountOrigin(account, testSenderAddresses) !== null
    const address = isTest
      ? account.label || account.email || t('common.account')
      : account.email || account.label || t('common.account')
    const ago = state.lastSuccess ? formatRelativeAgo(state.lastSuccess, locale) : null
    const time =
      state.percent !== null ? (
        <span className={accountStyles.time}>{state.percent} %</span>
      ) : ago && state.word !== 'importing' && state.word !== 'unavailable' ? (
        <span className={accountStyles.time} title={formatTimestamp(state.lastSuccess!)}>
          <SaraIcon name="action.refresh" size="xs" decorative />
          {ago}
        </span>
      ) : null
    const info = buildAccountInfo(entry, state)
    const actionRunning = isImap
      ? imapAccountActions[account.id]
      : oauthAccountActions[account.id]
    const resumeSync = () => {
      if (isImap) {
        void handleImapAccountSettings(account.id, { email_sync_enabled: true }, 'enable_future_sync')
      } else {
        void handleOAuthAccountSettings(
          oauthProvider,
          account.id,
          { auto_sync_products: Array.from(new Set([...(account.auto_sync_products ?? []), 'email'])) },
          'toggle_email'
        )
      }
    }
    const reconnect = () => {
      if (isImap) openReconnectImapPanel(account)
      else void handleOAuthAccountReconnect(oauthProvider, account)
    }
    const secretLink = needsApplication && canManageWorkspaceCredentials ? (
      <Button asChild variant="secondary" size="xs">
        <a href={`#oauth-${provider}`}>{t(fixSecret ? 'row.actions.replaceSecret' : 'row.actions.setup')}</a>
      </Button>
    ) : null
    const action = state.action && !needsApplication && !reconnectInForm ? (
      <Button
        type="button"
        variant="secondary"
        size="xs"
        loading={actionRunning === (state.action === 'resume' ? (isImap ? 'enable_future_sync' : 'toggle_email') : 'reconnect')}
        disabled={busy}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          if (state.action === 'resume') resumeSync()
          else reconnect()
        }}
      >
        {t(state.action === 'resume' ? 'row.actions.resume' : 'row.actions.reconnect')}
      </Button>
    ) : null

    const mailboxDav = isImap
      ? davForMailbox(davAccounts ?? [], account, (statuses.imap?.accounts ?? [])) : []
    const connectedParts = !isImap ? '' : [
      ...(account.status === 'revoked' ? [] : [connectText.mail]),
      ...(['calendar', 'contacts'] as const)
        .filter(part => mailboxDav.some(item => davProducts(item)[part])).map(part => connectText[part]),
    ].join(' · ')

    // --- panel
    const autoSyncProducts = account.auto_sync_products || []
    const toggleProduct = (product: 'calendar' | 'contacts' | 'email', checked: boolean) => {
      const next = new Set(autoSyncProducts)
      if (checked) next.add(product)
      else next.delete(product)
      void handleOAuthAccountSettings(
        oauthProvider,
        account.id,
        { auto_sync_products: Array.from(next) },
        `toggle_${product}`
      )
    }
    const period = imapImportPeriods[account.id] ?? accountImportPeriod(account)
    const savedPeriod = accountImportPeriod(account)
    const periodChanged =
      period.range_mode !== savedPeriod.range_mode ||
      (period.range_mode === 'months' && Number(period.months_back) !== Number(savedPeriod.months_back))
    const importPending = Object.prototype.hasOwnProperty.call(pendingImapImports, account.id)
    const importActive =
      importPending || Boolean(account.mail_import && !account.mail_import.finished_at)
    const folders = account.mail_folders ?? []
    const mainFolders = folders.filter((folder) => folder.role === 'inbox' || folder.role === 'sent')
    const otherFolders = folders.filter((folder) => folder.role !== 'inbox' && folder.role !== 'sent')
    const folderRow = (folder: MailFolderSummary) => (
      <div key={folder.source_id} className={accountStyles.folderRow}>
        <span className={accountStyles.folderName}>
          {folder.name}
          {folder.role === 'sent' ? <span> · {t('imap.sentFolder')}</span> : null}
        </span>
        <span className={accountStyles.folderCount}>
          {folder.messages === null
            ? t('imap.folderCountUnavailable')
            : t('imap.mailboxMessages', { count: folder.messages })}
        </span>
      </div>
    )
    const startImport = async () => {
      if (periodChanged) {
        const saved = await handleImapAccountSettings(
          account.id,
          {
            email: {
              range_mode: period.range_mode,
              months_back: period.range_mode === 'months' ? Number(period.months_back) : null,
            },
          },
          'update_import_period'
        )
        if (!saved) return
      }
      await resumeImapAccountImport(account, false, period)
    }
    const importPercent =
      account.mail_import && !account.mail_import.finished_at
        ? (() => {
            const { fetched, expected_total } = account.mail_import.counters
            return typeof fetched === 'number' && typeof expected_total === 'number' && expected_total > 0
              ? Math.min(100, Math.round((fetched / expected_total) * 100))
              : null
          })()
        : null
    const syncDisabled = Boolean(syncing[provider] || health?.state === 'reconnect_required' || health?.state === 'attention_required')
    // The head shows the state once. While the row is open, the panel owns "reconnect" as its main action.
    const needsReconnect = state.action === 'reconnect'
    const isOpen = openDetails[account.id] ?? false

    const reconnectButton = needsApplication ? (
      secretLink ?? <p className={accountStyles.hint}>{t(fixSecret ? 'row.reason.secretMember' : 'row.reason.applicationMember')}</p>
    ) : reconnectInForm ? null : (
      <Button
        variant={needsReconnect ? 'primary' : 'secondary'}
        size="sm"
        leadingIcon="action.refresh"
        loading={actionRunning === 'reconnect'}
        disabled={
          busy || savingImap || (!isImap && showWorkspaceCredentials && !oauthConfigs[oauthProvider]?.configured)
        }
        onClick={reconnect}
      >
        {t('row.actions.reconnect')}
      </Button>
    )

    const disconnectedPanel = (
      <>
        <AccountGroup title={t('row.groups.connection')}>
          <p className={accountStyles.hint}>{t(isImap ? 'row.danger.imap' : 'row.danger.oauth')}</p>
          <div className={accountStyles.line}>{reconnectButton}</div>
        </AccountGroup>
        <DangerZone
          title={t('row.mailRemoval.heading')}
          text={t('row.mailRemoval.hint')}
          actionLabel={t('row.mailRemoval.action')}
          disabled={busy || removingMail}
          onAction={() => void offerMailRemoval(account)}
        />
      </>
    )

    const panel = account.status === 'revoked' ? disconnectedPanel : (
      <>
        <AccountGroup title={t('row.groups.connection')}>
          {renderAddressRole(account.email, busy, true)}
          {isImap ? <>
            {davAccounts === null ? <p className={accountStyles.hint}>{t('dav.unavailable')}</p> : <>
              {!mailboxDav.length && <p className={accountStyles.hint}>{t('dav.mailOnly')}</p>}
              <ProviderConnectionParts accounts={mailboxDav} text={connectText}
                syncText={status => t(`dav.${status}`)}
                disconnectText={part => t(part === 'calendar' ? 'dav.disconnectCalendar' : 'dav.disconnectContacts')}
                onDisconnect={(item, part) => setDavDisconnect({ account: item, part })}
                addText={t('dav.addParts')}
                onAdd={() => openProviderPanel(/(^|\.)mail\.me\.com$/i.test(account.host ?? '') ? 'icloud' : 'other',
                  { email: account.email || '', mailboxId: account.id })} />
            </>}
            <div className={accountStyles.line}>
              <Button size="sm" variant="ghost" onClick={() => void loadInvitations(account.id)}>{t('dav.invitations')}</Button>
            </div>
            {invitations?.scope === roleScope && invitations?.account === account.id ? <div>
              {invitations.failed ? t('dav.unavailable') : !invitations.data ? t('dav.loading') : <>
                <p>{t('dav.evidence', { count: invitations.data.items.length, missing: invitations.data.missing })}</p>
                {invitations.data.items.length > 0 && <p className={accountStyles.hint}>
                  {t(invitations.data.items.some(item => item.links.length) ? 'dav.schedulingLinked' : 'dav.schedulingMail')}
                </p>}
                {invitations.data.items.map((item, index) => <p key={index}>
                  <a href={`/emails?message=${item.message}&timeframe=all`}>{item.title || item.method}</a>
                  {' · '}{[item.organizer, item.date, item.method, t(`dav.${item.state}`)].filter(Boolean).join(' · ')}
                  {item.links.map(link => <a key={link.id} href={`/calendar?event=${link.id}`}> · {link.name}</a>)}
                </p>)}
              </>}
            </div> : null}
          </> : null}
          <div className={accountStyles.line}>{reconnectButton}</div>
        </AccountGroup>

        <AccountGroup title={t('row.groups.sync')}>
          {isImap ? (
            <TooltipProvider delayDuration={250}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className={accountStyles.switchRow}>
                    <SaraIcon name="action.refresh" size="sm" decorative />
                    <Label htmlFor={`imap-sync-${account.id}`}>{t('imap.continuousSync')}</Label>
                    <Switch
                    flush
                      id={`imap-sync-${account.id}`}
                      checked={account.heartbeat_sync_enabled === true}
                      onCheckedChange={(checked) =>
                        void handleImapAccountSettings(
                          account.id,
                          { email_sync_enabled: checked },
                          checked ? 'enable_future_sync' : 'disable_future_sync'
                        )
                      }
                      disabled={busy}
                    />
                  </div>
                </TooltipTrigger>
                <TooltipContent>{t('imap.continuousSyncHelp')}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <>
              {(['calendar', 'contacts', 'email'] as const).map((kind) => (
                <div key={kind} className={accountStyles.switchRow}>
                  <Label htmlFor={`sync-${account.id}-${kind}`}>{t(`row.kinds.${kind}`)}</Label>
                  <Switch
                    flush
                    id={`sync-${account.id}-${kind}`}
                    checked={autoSyncProducts.includes(kind)}
                    onCheckedChange={(checked) => toggleProduct(kind, checked)}
                    disabled={busy}
                  />
                </div>
              ))}
              <div className={accountStyles.line}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  leadingIcon="action.refresh"
                  loading={Boolean(syncing[provider])}
                  disabled={syncDisabled}
                  onClick={() => void handleManualSync(provider, account.id)}
                >
                  {t('actions.syncNow')}
                </Button>
                {oauthProvider === 'google' ? (
                  <TooltipProvider delayDuration={250}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            loading={oauthAccountActions[account.id] === 'restart'}
                            disabled={busy || account.status !== 'active'}
                            onClick={() => void handleGoogleAccountRestart(account.id)}
                          >
                            {t('actions.restartSync')}
                          </Button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>{t('actions.restartSyncDescription')}</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                ) : null}
              </div>
            </>
          )}
        </AccountGroup>

        <AccountGroup
          title={t('row.groups.import')}
          help={
            isImap
              ? {
                  label: t('row.importHelp.label'),
                  title: t('imap.importPeriod'),
                  rows: [
                    { label: t('row.importHelp.appliesTo'), value: t('imap.importPeriodHelp') },
                    { label: t('row.importHelp.allowed'), value: t('row.importHelp.allowedValue') },
                  ],
                }
              : undefined
          }
        >
          {isImap ? (
            <>
              {renderImportPeriod(
                `imap-import-${account.id}`,
                period,
                (next) => setImapImportPeriods((previous) => ({ ...previous, [account.id]: next })),
                busy
              )}
              {importPercent !== null ? (
                <Progress
                  size="sm"
                  visuallyHiddenHeader
                  label={t('row.state.importing')}
                  statusText={`${importPercent} %`}
                  value={importPercent}
                />
              ) : null}
              {account.mail_import?.finished_at && account.mail_import.counters.limit_reached === true ? (
                <p>{formatMailImportProgress(account.mail_import, (key, values) => t(`compact.${key}`, values))}</p>
              ) : null}
              <div className={accountStyles.line}>
                {!importActive ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    leadingIcon="navigation.history"
                    disabled={busy || !validImportPeriod(period)}
                    onClick={() => void startImport()}
                  >
                    {t('actions.importHistory')}
                  </Button>
                ) : null}
                {account.mail_import && canResumeMailImport(account.mail_import) ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void resumeImapAccountImport(account)}
                  >
                    {t('imap.resumeImport')}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    window.location.href = `/operations/imports?provider=imap&account_id=${account.id}`
                  }}
                >
                  {t('row.actions.importLog')}
                </Button>
              </div>
            </>
          ) : (
            <div className={accountStyles.line}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                leadingIcon="navigation.history"
                disabled={busy}
                onClick={() => {
                  window.location.href = `/operations/imports?provider=${provider}&account_id=${account.id}`
                }}
              >
                {t('actions.importHistory')}
              </Button>
            </div>
          )}
        </AccountGroup>

        {isImap && folders.length > 0 ? (
          <AccountGroup
            title={t('row.groups.folders')}
            help={{
              label: t('row.foldersHelp.label'),
              title: t('row.groups.folders'),
              rows: [{ label: t('row.foldersHelp.stateLabel'), value: t('imap.folderSnapshot') }],
            }}
          >
            <div className={accountStyles.folders}>{mainFolders.map(folderRow)}</div>
            {otherFolders.length > 0 ? (
              <Accordion
                type="single"
                collapsible
                variant="plain"
                value={openDetails[`imap-folders:${account.id}`] ? 'more' : ''}
                onValueChange={(value) => rememberDetails(`imap-folders:${account.id}`, value === 'more')}
              >
                <AccordionItem value="more">
                  <AccordionTrigger>{t('imap.moreFolders', { count: otherFolders.length })}</AccordionTrigger>
                  <AccordionContent>
                    <div className={accountStyles.folders}>{otherFolders.map(folderRow)}</div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            ) : null}
          </AccountGroup>
        ) : null}

        <DangerZone
          title={t('row.danger.title')}
          text={t(isImap ? 'row.danger.imap' : 'row.danger.oauth')}
          actionLabel={t('actions.disconnect')}
          loading={actionRunning === 'disconnect'}
          disabled={busy}
          onAction={() => setDisconnectTarget({ provider, account })}
        />
      </>
    )

    return (
      <AccountRow
        key={`${provider}:${account.id}`}
        id={`integration-account-${account.id}`}
        dataAccount={account.id}
        open={isOpen}
        onToggle={(open) => rememberDetails(account.id, open)}
        icon={providerIcon(provider)}
        address={address}
        provider={connectedParts || t(`compact.providers.${provider}`)}
        tone={needsApplication ? 'danger' : state.tone}
        word={fixSecret ? t('row.state.invalidSecret') : needsApplication ? t('row.state.application') : t(`row.state.${state.word}`)}
        time={time}
        action={isOpen && needsReconnect ? null : action}
        info={<InfoPopover label={t('row.info.label')} title={address} reason={info.reason} rows={info.rows} />}
      >
        {panel}
      </AccountRow>
    )
  }

  const mailboxes = statuses.imap?.accounts ?? []
  const claimed = new Set(mailboxes.flatMap(mailbox =>
    davForMailbox(davAccounts ?? [], mailbox, mailboxes).map(item => item.account_id)))
  const calendarOnly = (davAccounts ?? []).filter(item => !claimed.has(item.account_id))
  const davFailed = (item: DavAccount) => item.sync_status === 'failed' ||
    davProducts(item).contacts && item.contacts_status === 'failed'
  const renderDavRow = (item: DavAccount) => (
    <AccountRow
      key={`caldav:${item.account_id}`}
      id={`integration-account-${item.account_id}`}
      dataAccount={item.account_id}
      open={openDetails[item.account_id] ?? false}
      onToggle={(open) => rememberDetails(item.account_id, open)}
      icon={<SaraIcon name="navigation.calendar" size="lg" decorative />}
      address={item.email || item.label}
      provider={(['calendar', 'contacts'] as const).filter(part => davProducts(item)[part]).map(part => connectText[part]).join(' · ')}
      tone={davFailed(item) ? 'warn' : 'ok'}
      word={t(`dav.${davFailed(item) ? 'failed' : item.sync_status}`)}
    >
      <AccountGroup title={t('row.groups.connection')}>
        <ProviderConnectionParts accounts={[item]} text={connectText}
          syncText={status => t(`dav.${status}`)}
          disconnectText={part => t(part === 'calendar' ? 'dav.disconnectCalendar' : 'dav.disconnectContacts')}
          onDisconnect={(account, part) => setDavDisconnect({ account, part })}
          addText={t('row.actions.reconnect')} />
        <div className={accountStyles.line}>
          <Button size="sm" variant="secondary" onClick={() => openProviderPanel(item.apple ? 'icloud' : 'other', { email: item.email, onlyCalendar: true })}>
            {t('row.actions.reconnect')}
          </Button>
        </div>
      </AccountGroup>
    </AccountRow>
  )

  const renderUnavailableProviderRow = (provider: MailProvider) => (
    <AccountRow
      key={`unavailable:${provider}`}
      id={`integration-provider-${provider}`}
      open={openDetails[provider] ?? false}
      onToggle={(open) => rememberDetails(provider, open)}
      icon={providerIcon(provider)}
      address={t(`providers.${provider}`)}
      provider={t(`compact.providers.${provider}`)}
      tone="idle"
      word={t('row.state.unavailable')}
      info={<InfoPopover label={t('row.info.label')} title={t(`providers.${provider}`)} reason={t('compact.statusUnavailable')} />}
    >
      <AccountGroup title={t('row.groups.connection')}>
        <p className={accountStyles.hint}>{t('compact.statusUnavailable')}</p>
      </AccountGroup>
    </AccountRow>
  )

  const personalTelegramRow = () => {
    const known = personalTelegramKnownEmpty
    return (
      <AccountRow
        key="telegram"
        id="integration-provider-telegram"
        open={openDetails.telegram ?? false}
        onToggle={(open) => rememberDetails('telegram', open)}
        icon={<TelegramBrandIcon className={styles.brand} />}
        address={t('telegram.personalTitle')}
        provider={t('telegram.personalProvider')}
        tone="idle"
        word={known ? t('telegram.personalNotLinked') : t('telegram.personalStatusUnknown')}
      >
        <AccountGroup title={t('row.groups.link')}>
          <div className={accountStyles.telegramBody}>
            <p className={accountStyles.hint}>
              {known
                ? t('telegram.personalNotLinkedHelp')
                : personalTelegramReadAvailable
                  ? t('telegram.personalLinkUnconfirmed')
                  : t('telegram.personalStatusUnknownHelp')}
            </p>
            {canManageWorkspaceCredentials ? (
              <div className={accountStyles.line}>
                <Button asChild variant="ghost" size="sm">
                  <a href="#workspace-connections">{t('telegram.workspaceSettingsLink')}</a>
                </Button>
              </div>
            ) : null}
            {personalTelegramRecordsAvailable && (personalTelegramAccounts ?? []).length > 0 ? (
              <div className={accountStyles.folders}>
                {(personalTelegramAccounts ?? []).map((account, index) =>
                  isReadablePersonalTelegramAccount(account) ? (
                    <div key={account.id} className={accountStyles.folderRow}>
                      <span className={accountStyles.folderName}>
                        {account.email || account.label || t('telegram.personalUnlabeledAccount')}
                      </span>
                      {account.label && account.label !== (account.email || account.label) ? (
                        <span className={accountStyles.folderCount}>{account.label}</span>
                      ) : null}
                    </div>
                  ) : (
                    <div key={`unavailable:${index}`} className={accountStyles.folderRow}>
                      <span>{t('telegram.personalSavedAccountUnavailable')}</span>
                    </div>
                  )
                )}
              </div>
            ) : null}
          </div>
        </AccountGroup>
      </AccountRow>
    )
  }

  if (loading) {
    const skeletonRows = (count: number) =>
      Array.from({ length: count }, (_, index) => (
        <div key={index} className={styles.skeletonRow}>
          <Skeleton size="md" className={styles.skeletonMark} />
          <div className={styles.skeletonLines}>
            <Skeleton size="sm" className={styles.skeletonTitle} />
            <Skeleton size="xs" className={styles.skeletonDetail} />
          </div>
          <Skeleton size="sm" className={styles.skeletonState} />
        </div>
      ))
    if (presentation === 'overview') return <div aria-busy="true">{skeletonRows(4)}</div>
    return (
      <div className={className} aria-busy="true">
        {header ? (
          <div className={accountStyles.toolbar}>
            <div className={accountStyles.toolbarHeader}>{header}</div>
          </div>
        ) : null}
        <Card flush>{skeletonRows(showPersonalConnections ? 4 : 1)}</Card>
      </div>
    )
  }

  const personalTelegram = statuses.telegram
  const personalTelegramAccounts = Array.isArray(personalTelegram?.accounts)
    ? personalTelegram.accounts
    : null
  const isReadablePersonalTelegramAccount = (
    account: unknown
  ): account is NonNullable<IntegrationStatus['accounts']>[number] => {
    if (!account || typeof account !== 'object') return false
    const entry = account as Record<string, unknown>
    return (
      typeof entry.id === 'string' &&
      (entry.email == null || typeof entry.email === 'string') &&
      (entry.label == null || typeof entry.label === 'string')
    )
  }
  const personalTelegramRecordsAvailable =
    statusRequestAvailable &&
    personalTelegram?.status_access === 'available' &&
    personalTelegramAccounts !== null
  const personalTelegramReadAvailable =
    statusRequestAvailable &&
    personalTelegram?.status_access === 'available' &&
    typeof personalTelegram.connected === 'boolean' &&
    personalTelegramAccounts !== null &&
    personalTelegramAccounts.every(isReadablePersonalTelegramAccount)
  const personalTelegramKnownEmpty =
    personalTelegramReadAvailable &&
    personalTelegram.connected === false &&
    personalTelegramAccounts?.length === 0

  if (presentation === 'overview') {
    return (
      <div className={accountStyles.overview}>
        {!statusRequestAvailable ? (
          <div className={styles.inset}><StateNotice kind="partial" message={t('compact.statusUnavailable')} /></div>
        ) : null}
        {(['google', 'microsoft', 'imap'] as const).map((provider) => {
          const status = statuses[provider]
          if (!status)
            return (
              <a
                key={provider}
                href="#your-accounts"
                className={accountStyles.overviewRow}
              >
                <span className={cn(styles.mark, accountStyles.overviewMark)}>{providerIcon(provider)}</span>
                <span className={styles.rowText}>
                  <span className={styles.rowTitle}>{t(`providers.${provider}`)}</span>
                  <span className={styles.rowDetail}>{t('compact.statusUnavailable')}</span>
                </span>
              </a>
            )
          const unavailable =
            status.status_access === 'unavailable' ||
            status.status_access === 'authorization_limited'
          const accounts = status.accounts ?? []
          if (accounts.length === 0 && !status.connected && !unavailable) return null
          const rows: NonNullable<IntegrationStatus['accounts']> =
            accounts.length > 0
              ? accounts
              : [
                  {
                    id: provider,
                    email: status.primary_account_email ?? null,
                    label: null,
                    status: 'unknown',
                  },
                ]
          return rows.map((account) => {
            const reconnectRequired = accountCredentialHealth(status, account)?.state === 'reconnect_required'
            const busy = Boolean(provider === 'imap'
              ? imapAccountActions[account.id]
              : oauthAccountActions[account.id])
            const timestamps = [
              account.last_email_sync,
              account.last_calendar_sync,
              account.last_contacts_sync,
            ]
              .filter((value): value is string => typeof value === 'string')
              .sort()
            const lastSync =
              lastSuccessfulAccountSync(account) ??
              timestamps.at(-1) ??
              (accounts.length === 0 ? status.lastSyncAt : undefined)
            const knownSync = Boolean(lastSync && Number.isFinite(new Date(lastSync).getTime()))
            const stale = Boolean(
              knownSync && Date.now() - new Date(lastSync!).getTime() >= 24 * 60 * 60 * 1000
            )
            const importing = Boolean(currentAccountImport(account))
            const credentialState = status.credentialHealth?.state
            const attention = accountSyncAttention(provider, account,
              credentialState === 'reconnect_required' || credentialState === 'attention_required' ? credentialState : null)
            const disconnected = account.status === 'revoked'
            const needsAttention = !importing && !disconnected && (unavailable || Boolean(attention) || stale)
            return (
              <div key={account.id} data-integration-overview-account={account.id}>
                <a
                  href={`#integration-account-${account.id}`}
                  className={accountStyles.overviewRow}
                >
                  <span className={cn(styles.mark, accountStyles.overviewMark)}>{providerIcon(provider)}</span>
                  <span className={styles.rowText}>
                    <span className={styles.rowTitle}>
                      {breakAtSign(account.email || account.label || t(`providers.${provider}`))}
                    </span>
                    <span className={styles.rowDetail}>{t(`compact.providers.${provider}`)}</span>
                  </span>
                  {!reconnectRequired ? <StatusDot
                    className={accountStyles.overviewState}
                    title={knownSync ? formatTimestamp(lastSync!) : undefined}
                    tone={needsAttention ? 'warning' : !disconnected && (knownSync || importing) ? 'success' : 'neutral'}
                  >
                    {unavailable
                      ? t('status.unavailable')
                      : disconnected
                      ? t('row.state.disconnected')
                      : importing
                        ? formatAccountSync(lastSync, account)
                        : attention?.credentialAction === 'reconnect_required'
                        ? t('syncErrorAuthentication')
                        : attention?.error
                        ? t(attention.automaticSyncDisabled ? 'compact.syncInterruptedPaused' : 'compact.syncInterrupted')
                        : attention?.automaticSyncDisabled
                        ? t('compact.syncPaused')
                        : attention?.credentialAction
                        ? t('status.attentionRequired')
                        : knownSync || importing
                          ? formatAccountSync(lastSync)
                          : t('compact.syncTimeUnavailable')}
                  </StatusDot> : null}
                </a>
                <div className={accountStyles.overviewBody}>
                  {reconnectRequired && provider !== 'imap' ? (
                    <div className={accountStyles.line}>{renderOAuthReconnectState(provider, account)}</div>
                  ) : null}
                  {disconnected ? null : renderAddressRole(account.email, busy)}
                  {provider === 'imap' && !disconnected && account.heartbeat_sync_enabled === false &&
                    attention?.credentialAction !== 'reconnect_required' ? (
                    <Button variant="neutral" size="sm" className={accountStyles.overviewAction} disabled={busy}
                      onClick={() => void handleImapAccountSettings(account.id, { email_sync_enabled: true }, 'enable_future_sync')}>
                      {t('imap.restartSync')}
                    </Button>
                  ) : null}
                  {provider === 'imap' && lastActionState?.diagnostics?.account_id === account.id ? (
                    <p className={styles.rowDetail} role={lastActionState.status === 'failed' ? 'alert' : 'status'}>
                      {lastActionState.summary}
                    </p>
                  ) : null}
                </div>
              </div>
            )
          })
        })}
        <a href="#your-accounts" className={accountStyles.overviewRow}>
          <span className={styles.mark}>
            <TelegramBrandIcon className={styles.brand} />
          </span>
          <span className={styles.rowText}>
            <span className={styles.rowTitle}>{t('telegram.personalTitle')}</span>
            <span className={styles.rowDetail}>
              {personalTelegramKnownEmpty
                ? t('telegram.personalNotLinked')
                : t('telegram.personalStatusUnknown')}
            </span>
          </span>
        </a>
        <a href="#your-accounts" className={cn(accountStyles.overviewRow, accountStyles.overviewAdd)}>
          <SaraIcon name="action.create" size="sm" decorative />
          {t('oauth.addAccount')}
        </a>
      </div>
    )
  }

  const disconnectLabel = disconnectTarget
    ? disconnectTarget.account.email || disconnectTarget.account.label || t('common.account')
    : ''
  const imapConnectDisabled =
    savingImap || imapSetupLoading ||
    !imapForm.account_label.trim() ||
    !imapForm.host.trim() ||
    !imapForm.port.trim() ||
    !imapForm.username.trim() ||
    !imapForm.password ||
    !validImportPeriod(imapForm)

  if (compactAccountList) {
    return (
      <div className={className}>
        <div className={accountStyles.toolbar}>
          <div className={accountStyles.toolbarHeader}>{header}</div>
          <div className={accountStyles.toolbarActions}>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.refresh"
              aria-label={t('row.refreshLabel')}
              title={t('row.refreshLabel')}
              loading={refreshing}
              onClick={() => void fetchStatuses({ userInitiated: true })}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="secondary" size="sm" leadingIcon="action.create">
                  {t('oauth.addAccount')}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void handleConnect('google')}>
                  <span className={styles.menuBrand}>
                    <GoogleBrandIcon className={styles.brandSmall} />
                    {t('compact.providers.google')}
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void handleConnect('microsoft')}>
                  <span className={styles.menuBrand}>
                    <MicrosoftBrandIcon className={styles.brandSmall} />
                    {t('compact.providers.microsoft')}
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem icon="navigation.calendar" onSelect={() => openProviderPanel('icloud')}>
                  {t('dav.icloud')}
                </DropdownMenuItem>
                <DropdownMenuItem icon="entity.email" onSelect={() => openProviderPanel('other')}>
                  {connectText.otherProvider}
                </DropdownMenuItem>
                <DropdownMenuItem icon="action.upload" onSelect={() => setArchivePanelOpen(true)}>
                  {t('archive.title')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        <div id="caldav">
        <Card flush>
          <ul className={accountStyles.list}>
            {realEntries.map(renderAccountRow)}
            {calendarOnly.map(renderDavRow)}
            {unavailableProviders.map(renderUnavailableProviderRow)}
            {personalTelegramRow()}
          </ul>
          <div className={accountStyles.archives}>
            <MailArchiveImports />
          </div>
        </Card>
        </div>

        <Dialog open={!!providerPanel && providerPanel.scope === roleScope}
          onOpenChange={open => { if (!open) { setProviderPanel(null); void fetchStatuses() } }}>
          {providerPanel && <DialogContent closeLabel={t('common.cancel')}
            title={providerPanel.provider === 'icloud' ? t('dav.icloud') : connectText.otherProvider}
            description={connectText.allThree}>
            <ProviderConnectForm provider={providerPanel.provider} locale={locale} email={providerPanel.email} onlyCalendar={providerPanel.onlyCalendar}
              mailbox={providerPanel.mailboxId ? { id: providerPanel.mailboxId } : undefined}
              mailImport={providerPanel.mailboxId ? undefined : {
                value: validImportPeriod(providerImport) ? { range_mode: providerImport.range_mode,
                  months_back: providerImport.range_mode === 'months' ? Number(providerImport.months_back) : null } : undefined,
                field: renderImportPeriod('provider-connect', providerImport, setProviderImport, false, 'md'),
              }}
              onDone={result => {
                const line = connectedLine(locale, providerPanel.provider, connectedParts(result))
                setProviderPanel(null)
                if (line) toast({ title: line })
                void fetchStatuses()
              }} />
          </DialogContent>}
        </Dialog>
        <AlertDialog open={davDisconnect !== null} onOpenChange={open => { if (!open) setDavDisconnect(null) }}>
          {davDisconnect ? <AlertDialogContent
            title={t(davDisconnect.part === 'calendar' ? 'dav.disconnectCalendar' : 'dav.disconnectContacts')}
            verb={t('row.disconnect.verb')}
            target={davDisconnect.account.email}
            consequence={t('dav.disconnectConsequence')}
            cancelLabel={t('common.cancel')}
            confirmLabel={t('actions.disconnect')}
            onConfirm={() => {
              const target = davDisconnect
              setDavDisconnect(null)
              void disconnectDav(target.account, target.part)
            }}
          /> : null}
        </AlertDialog>
        <MailArchiveImportDialog open={archivePanelOpen} onOpenChange={setArchivePanelOpen} />

        {testEntries.length > 0 ? (
          <Accordion type="single" collapsible variant="plain" className={accountStyles.testData}>
            <AccordionItem value="test-data">
              <AccordionTrigger>{t('row.testData', { count: testEntries.length })}</AccordionTrigger>
              <AccordionContent flush>
                <Card flush>
                  <ul className={accountStyles.list}>{testEntries.map(renderAccountRow)}</ul>
                </Card>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        ) : null}

        <Dialog
          open={imapPanelOpen}
          onOpenChange={(open) => {
            if (!savingImap) setImapPanelOpen(open)
          }}
        >
          <DialogContent
            title={imapCredentialMode === 'reconnect' ? t('imap.reconnectMailbox') : t('actions.addMailbox')}
            description={imapPasswordHint ? <>
              {t('imap.setup.appPasswordHelp')}{' '}
              <a href={imapPasswordHint.help_url} target="_blank" rel="noopener noreferrer" className={styles.inlineLink}>
                {t('imap.setup.providerHelpLink')}
              </a>
            </> : imapOAuthProvider ? t('imap.setup.oauthHelp') : t('imap.passwordHelp')}
            closeLabel={t('common.cancel')}
          >
            <div className={accountStyles.dialogStack}>
              <div className={accountStyles.dialogFields}>
                {(
                  [
                    ['account_label', 'accountLabel', 'accountPlaceholder', 'text'],
                    ['account_email', 'emailAddress', 'emailPlaceholder', 'text'],
                    ['host', 'host', 'hostPlaceholder', 'text'],
                    ['port', 'port', 'portPlaceholder', 'text'],
                    ['username', 'username', 'usernamePlaceholder', 'text'],
                    ['password', 'password', 'passwordPlaceholder', 'password'],
                  ] as const
                ).filter(([field]) => !imapOAuthProvider || field === 'account_email').map(([field, label, placeholder, type]) => (
                  <Field key={field} label={t(`imap.${label}`)}>
                    <Input
                      id={`integration-imap-${field}`}
                      name={`integration-imap-${field}`}
                      autoComplete={type === 'password' ? 'new-password' : 'off'}
                      autoCapitalize="none"
                      spellCheck={false}
                      type={type}
                      value={imapForm[field]}
                      onChange={(event) =>
                        changeImapField(field, event.target.value)
                      }
                      placeholder={t(`imap.${placeholder}`)}
                    />
                  </Field>
                ))}
              </div>
              {!imapOAuthProvider ? <>
              {renderImportPeriod(
                'imap-connect',
                imapForm,
                (period) => setImapForm((previous) => ({ ...previous, ...period })),
                savingImap,
                'md'
              )}
              <p className={accountStyles.hint}>{t('row.importHelp.allowedValue')}</p>
              <div className={accountStyles.switchRow}>
                <Label htmlFor="imap-connect-tls">{t('imap.tls')}</Label>
                <Switch
                    flush
                  id="imap-connect-tls"
                  checked={imapForm.secure}
                  onCheckedChange={(checked) => changeImapField('secure', checked)}
                />
              </div>
              <p className={accountStyles.hint}>{t('imap.tlsHelp')}</p>
              </> : null}
              {imapConnectStage !== 'idle' ? (
                <div className={accountStyles.dialogInfo}>
                  <InfoText label={t('imap.setup.connectionInfo')}>
                    <p className={accountStyles.infoText}>{imapConnectStage === 'failed' ? t('imap.connectionFailed')
                      : imapConnectStage === 'success' ? t('imap.connectionFinished') : t('imap.connectionInProgress')}</p>
                    <p className={accountStyles.infoText}>{imapConnectStage === 'failed' ? t('imap.connectionFailedHelp')
                      : imapConnectStage === 'success' ? t('imap.connectionFinishedHelp') : t('imap.connectionInProgressHelp')}</p>
                  </InfoText>
                </div>
              ) : null}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="neutral"
                size="sm"
                disabled={savingImap}
                onClick={() => setImapPanelOpen(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={savingImap || imapSetupLoading}
                disabled={imapOAuthProvider ? savingImap || imapSetupLoading : imapConnectDisabled}
                onClick={() => imapOAuthProvider ? void handleConnect(imapOAuthProvider) : void handleConnectImap()}
              >
                {imapOAuthProvider ? t(`imap.setup.oauth.${imapOAuthProvider}`)
                  : imapCredentialMode === 'reconnect' ? t('imap.reconnectMailbox') : t('actions.addMailbox')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <AlertDialog
          open={disconnectTarget !== null}
          onOpenChange={(open) => {
            if (!open) setDisconnectTarget(null)
          }}
        >
          {disconnectTarget ? (
            <AlertDialogContent
              title={t('row.disconnect.title')}
              verb={t('row.disconnect.verb')}
              target={disconnectLabel}
              consequence={t(
                disconnectTarget.provider === 'imap' ? 'row.danger.imap' : 'row.danger.oauth'
              )}
              cancelLabel={t('common.cancel')}
              confirmLabel={t('actions.disconnect')}
              onConfirm={() => {
                const target = disconnectTarget
                setDisconnectTarget(null)
                if (target.provider === 'imap') void handleDisconnectImapAccount(target.account)
                else void handleDisconnectOAuthAccount(target.provider as OAuthProvider, target.account)
              }}
            />
          ) : null}
        </AlertDialog>
        <AlertDialog open={mailRemovalTarget !== null} onOpenChange={(open) => {
          if (!open && !removingMail) setMailRemovalTarget(null)
        }}>
          {mailRemovalTarget ? (
            <AlertDialogContent
              title={t('row.mailRemoval.title')}
              verb={mailRemovalTarget.counts ? t('row.mailRemoval.counts', {
                mails: mailRemovalTarget.counts.mails,
                attachments: mailRemovalTarget.counts.attachments,
                threads: mailRemovalTarget.counts.threads,
                knowledge: mailRemovalTarget.counts.knowledge_units,
              }) : t('row.mailRemoval.loading')}
              target={mailRemovalTarget.label}
              consequence={t(mailRemovalTarget.counts?.archived_at ? 'row.mailRemoval.alreadyArchived' : 'row.mailRemoval.consequence')}
              cancelLabel={t('row.mailRemoval.retain')}
              confirmLabel={t('row.mailRemoval.action')}
              confirmLoading={removingMail}
              confirmDisabled={!mailRemovalTarget.counts || Boolean(mailRemovalTarget.counts.archived_at)}
              onConfirm={(event) => { event.preventDefault(); void handleRemoveAccountMail() }}
            />
          ) : null}
        </AlertDialog>
      </div>
    )
  }

  const scopeLabel = describeWorkspaceScope(workspaceScope)
  return (
    <div className={cn(styles.stackTight, className)}>
      {/*
        `mode="workspace"` edits tenant-scoped OAuth applications and `mode="account"` connects
        mailboxes into the active workspace; the page says which workspace that is.
        The refresh outcome is stated rather than left to be inferred: `partial` and `error` differ
        from `ok`, because what is on screen may then be stale.
      */}
      <div>
      <div className={styles.toolbar}>
        <p
          className={styles.rowTitle}
          title={scopeLabel.state === 'unknown' ? t('scope.unknownTitle') : scopeLabel.title}
        >
          <small>
            {showWorkspaceCredentials ? t('scope.workspaceCredentialsFor') : t('scope.connectingInto')}
          </small>
          <span className={scopeLabel.state === 'unknown' ? styles.warn : undefined}>
            {scopeLabel.state === 'unknown' ? t('scope.unknown') : scopeLabel.label}
          </span>
        </p>
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          loading={refreshing}
          onClick={() => void fetchStatuses({ userInitiated: true })}
        >
          {t('actions.refresh')}
        </Button>
      </div>
      <div aria-live="polite">
        {refreshOutcome ? (
          <p
            className={cn(
              styles.rowDetail,
              refreshOutcome.status === 'partial' && styles.warn,
              refreshOutcome.status === 'error' && styles.danger
            )}
          >
            {refreshOutcome.message}
          </p>
        ) : null}
      </div>
      </div>
      {actionError ? (
        <StructuredErrorCard
          title={t('errors.actionFailed')}
          message={actionError}
          details={t('errors.actionFailedDetails')}
          onRetry={() => void fetchStatuses({ userInitiated: true })}
          retryLabel={t('actions.refresh')}
          detailLabels={{ show: t('errors.showDetails'), hide: t('errors.hideDetails') }}
        />
      ) : null}
      {lastActionState.status !== 'idle' ? (
        <RunStatusPanel
          aria-label={t('actions.lastAction')}
          title={t('actions.lastAction')}
          status={lastActionState.status}
          summary={lastActionState.summary || t('actions.noActionYet')}
          runId={lastActionState.runId}
          startedAt={lastActionState.startedAt}
          finishedAt={lastActionState.finishedAt}
          diagnostics={lastActionState.diagnostics}
          labels={{
            queued: t('runStatus.queued'),
            running: t('runStatus.running'),
            success: t('runStatus.success'),
            partial: t('runStatus.partial'),
            failed: t('runStatus.failed'),
            blocked: t('runStatus.blocked'),
            needsInput: t('runStatus.needsInput'),
            unknown: t('runStatus.unknown'),
            showDiagnostics: t('runStatus.showDiagnostics'),
            hideDiagnostics: t('runStatus.hideDiagnostics'),
            runId: t('runStatus.runId'),
            started: t('runStatus.started'),
            finished: t('runStatus.finished'),
            noResult: t('runStatus.noResult'),
          }}
        />
      ) : null}

      {/* Workspace OAuth applications live in WorkspaceOAuthApplications beside this workspace bot. */}
      {showWorkspaceCredentials ? (
        <Accordion type="single" collapsible variant="plain">
          <AccordionItem value="telegram-bot">
            <AccordionTrigger
              description={
                <>
                  {t('telegram.bindings')}:{' '}
                  {telegramStatusAvailable
                    ? telegramStatus?.bindings_count || 0
                    : t('status.unavailable')}
                  {' · '}
                  {t('telegram.version')}:{' '}
                  {telegramStatusAvailable
                    ? (telegramStatus?.version ?? t('status.notConfigured'))
                    : t('status.unavailable')}
                  <br />
                  {t('telegram.credentialNotice')}
                </>
              }
              aside={
                <Badge
                  size="xs"
                  tone={telegramStatusAvailable && telegramStatus?.configured ? 'success' : 'neutral'}
                  icon={telegramStatusAvailable && telegramStatus?.configured ? undefined : false}
                >
                  {telegramStatusAvailable
                    ? telegramStatus?.configured
                      ? t('status.configured')
                      : t('status.notConfigured')
                    : t('status.unavailable')}
                </Badge>
              }
            >
              <span className={styles.menuBrand}>
                <TelegramBrandIcon className={styles.brandSmall} />
                {t('telegram.title')}
              </span>
            </AccordionTrigger>
            <AccordionContent>
              <div className={styles.form}>
                <div className={accountStyles.switchRow}>
                  <Label htmlFor="telegram-enabled">{t('telegram.enabled')}</Label>
                  <Switch
                    flush
                    id="telegram-enabled"
                    checked={telegramForm.enabled}
                    onCheckedChange={(checked) =>
                      setTelegramForm((prev) => ({ ...prev, enabled: checked }))
                    }
                    disabled={!telegramStatusAvailable}
                  />
                </div>
                <div className={styles.fields}>
                  <Field label={t('telegram.botToken')}>
                    <Input
                      id="telegram-token"
                      name="integration-telegram-token"
                      autoComplete="new-password"
                      autoCapitalize="none"
                      spellCheck={false}
                      type="password"
                      placeholder={
                        telegramStatus?.configured
                          ? t('telegram.rotatePlaceholder')
                          : t('telegram.tokenPlaceholder')
                      }
                      value={telegramForm.bot_token}
                      disabled={!telegramStatusAvailable}
                      onChange={(e) =>
                        setTelegramForm((prev) => ({ ...prev, bot_token: e.target.value }))
                      }
                    />
                  </Field>
                  <Field label={t('telegram.webhookSecret')}>
                    <Input
                      id="telegram-secret"
                      name="integration-telegram-secret"
                      autoComplete="new-password"
                      autoCapitalize="none"
                      spellCheck={false}
                      type="password"
                      placeholder={
                        telegramStatus?.configured
                          ? t('telegram.rotatePlaceholder')
                          : t('telegram.secretPlaceholder')
                      }
                      value={telegramForm.webhook_secret}
                      disabled={!telegramStatusAvailable}
                      onChange={(e) =>
                        setTelegramForm((prev) => ({ ...prev, webhook_secret: e.target.value }))
                      }
                    />
                  </Field>
                </div>
                <p className={styles.rowDetail}>{t('telegram.legacyNotice')}</p>
                <div className={styles.actions}>
                  <Button
                    size="sm"
                    onClick={handleSaveTelegram}
                    loading={savingTelegram}
                    disabled={!telegramStatusAvailable}
                  >
                    {t('telegram.save')}
                  </Button>
                </div>
                {telegramStatus?.configured ? (
                  <DangerZone
                    title={t('telegram.disconnectTitle')}
                    text={t('telegram.disconnectDescription')}
                    actionLabel={t('actions.disconnect')}
                    disabled={!telegramStatusAvailable}
                    onAction={handleDisconnectTelegram}
                  />
                ) : null}
              </div>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
    </div>
  )
}
