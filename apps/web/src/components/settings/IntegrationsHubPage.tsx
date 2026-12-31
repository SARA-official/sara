'use client'

import { Suspense, useCallback, useEffect, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Card,
  SaraIcon,
  SegmentedControl,
  Skeleton,
  StateNotice,
  StatusDot,
  Tabs,
  TabsList,
  TabsTrigger,
  cardVariants,
  type IconName,
} from '@/design-system'
import { AIRuntimeModelSettingsPanel } from './AIRuntimeModelSettingsPanel'
import { ProviderEgressPolicySection } from './ProviderEgressPolicySection'
import { ApiKeysSettingsContent } from './ApiKeysSettingsContent'
import { DefaultIntegrationAccounts } from './DefaultIntegrationAccounts'
import { IntegrationSettings } from './IntegrationSettings'
import { InfoPopover } from './IntegrationAccountParts'
import type { AccountSyncAttention } from './integration-sync-status'
import { SearchSettings, type SearchSettingsSummary } from './SearchSettings'
import { WorkspaceOAuthApplications, type OAuthReconnectAccount } from './WorkspaceOAuthApplications'
import { IntegrationCallbackBanner } from './IntegrationCallbackBanner'
import { IntegrationConnections } from './IntegrationConnections'
import { getCurrentTenant, type CurrentTenant } from '@/lib/api/current-tenant'
import { SettingsPageFrame } from './shared/SettingsPageFrame'
import { isWorkspaceAdminTenant } from './settings-route-policy'
import styles from './IntegrationsHub.module.css'

type Tab = 'overview' | 'communication' | 'business' | 'ai' | 'custom'
type Scope = 'all' | 'mine' | 'workspace'
const TABS = [
  { id: 'overview', icon: 'navigation.overview' },
  { id: 'communication', icon: 'entity.email' },
  { id: 'business', icon: 'entity.work' },
  { id: 'ai', icon: 'entity.aiModel' },
  { id: 'custom', icon: 'entity.code' },
] as const satisfies ReadonlyArray<{ id: Tab; icon: IconName }>
const SCOPES = [
  { id: 'all', icon: 'action.structureGrouped' },
  { id: 'mine', icon: 'navigation.profile' },
  { id: 'workspace', icon: 'entity.company' },
] as const satisfies ReadonlyArray<{ id: Scope; icon: IconName }>
const HASH_TABS: Record<string, Tab> = {
  'connection-result': 'communication',
  'oauth-microsoft': 'communication',
  'oauth-google': 'communication',
  'your-accounts': 'communication',
  'default-accounts': 'communication',
  'workspace-connections': 'communication',
  'mail-calendar-chat': 'communication',
  'ai-providers': 'ai',
  'search-providers': 'ai',
  'web-search': 'ai',
  'ai-models': 'ai',
  'business-apps': 'business',
  plugins: 'business',
  'custom-apis': 'custom',
  'connection-trash': 'custom',
  overview: 'overview',
}

/**
 * One card of the overview, or the bare panel of its tab. It is one component on purpose: the content keeps its state
 * and its reads when the reader switches between the overview and the tab, so the frame may not change the element.
 */
function HubPanel({
  framed,
  icon,
  title,
  description,
  action,
  children,
  ...props
}: {
  framed: boolean
  hidden: boolean
  id?: string
  icon: IconName
  title: string
  description: string
  action: ReactNode
  children: ReactNode
}) {
  return (
    <section
      {...props}
      className={framed ? cardVariants() : undefined}
      data-flush={framed || undefined}
    >
      {framed ? (
        <div className={styles.cardHead}>
          <SaraIcon name={icon} size="md" decorative />
          <div className={styles.cardHeadText}>
            <h2 className={styles.sectionTitle}>{title}</h2>
            <p className={styles.rowDetail}>{description}</p>
          </div>
          {action}
        </div>
      ) : null}
      {children}
    </section>
  )
}

export function IntegrationsHubPage() {
  const searchT = useTranslations('settings.searchPage')
  const t = useTranslations('settings.integrationsPage')
  const d = useTranslations('settings.integrationsPage.redesign')
  const [tenant, setTenant] = useState<CurrentTenant | null>(null)
  const [tenantLoading, setTenantLoading] = useState(true)
  const [tenantUnavailable, setTenantUnavailable] = useState(false)
  const [tab, setTab] = useState<Tab>('overview')
  const [scope, setScope] = useState<Scope>('all')
  type Provider = OAuthReconnectAccount['provider']
  const [secretIssue, setSecretIssue] = useState<Provider | null>(null)
  const [missingApp, setMissingApp] = useState<Provider | null>(null)
  const [rotatedProviders, setRotatedProviders] = useState<Provider[]>([])
  const [repairTarget, setRepairTarget] = useState<{ provider: Provider } | null>(null)
  const [workspaceConnectionsMounted, setWorkspaceConnectionsMounted] = useState(false)
  const [workspaceConnectionsOpen, setWorkspaceConnectionsOpen] = useState(false)
  const [modelSettingsMounted, setModelSettingsMounted] = useState(false)
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false)
  const [searchSummary, setSearchSummary] = useState<SearchSettingsSummary>({ state: 'loading' })
  const [customCount, setCustomCount] = useState<number | null>(null)
  const [pluginCount, setPluginCount] = useState<number | null>(null)
  const [aiProviders, setAiProviders] = useState<
    { id: string; name: string; maskedKey: string }[] | null
  >(null)
  const [accountSummary, setAccountSummary] = useState<{
    state: 'ready' | 'unavailable'
    count: number
    providersWithCredentialIssues: number
    providersWithStaleSync: number
    attentionAccounts?: AccountSyncAttention[]
    reconnectAccounts?: OAuthReconnectAccount[]
    syncingProviders?: string[]
    rejectedProviders?: Provider[]
    connect?: (provider: Provider) => void
  } | null>(null)
  const [defaultsSummary, setDefaultsSummary] = useState<{
    state: 'ready' | 'unavailable'
    unset: number
    unavailable: number
  } | null>(null)

  const rejectedProviders = (['microsoft', 'google'] as const).filter((provider) =>
    !rotatedProviders.includes(provider) &&
    (secretIssue === provider || accountSummary?.rejectedProviders?.includes(provider))
  )

  const loadTenantAccess = useCallback(async () => {
    setTenantLoading(true)
    setTenantUnavailable(false)
    setTenant(null)
    try {
      const currentTenant = await getCurrentTenant()
      if (!currentTenant) {
        setTenantUnavailable(true)
        return
      }
      setTenant(currentTenant)
    } catch {
      setTenantUnavailable(true)
    } finally {
      setTenantLoading(false)
    }
  }, [])
  useEffect(() => {
    void loadTenantAccess()
  }, [loadTenantAccess])
  const canManageWorkspace = isWorkspaceAdminTenant(tenant)
  const showPersonal = scope !== 'workspace'
  const showWorkspace = scope !== 'mine'
  const overview = tab === 'overview'
  useEffect(() => {
    const openDeepLink = () => {
      const target = window.location.hash.slice(1)
      const workspaceTarget = target === 'workspace-connections' || target === 'oauth-microsoft' || target === 'oauth-google'
      const accountTarget =
        target.startsWith('integration-account-') || target.startsWith('integration-provider-')
      const nextTab = accountTarget ? 'communication' : HASH_TABS[target]
      if (!nextTab) return
      setTab(nextTab)
      if (
        workspaceTarget ||
        nextTab === 'ai' ||
        nextTab === 'business' ||
        nextTab === 'custom'
      ) {
        setScope((current) => (current === 'mine' ? 'all' : current))
      } else if (target === 'your-accounts' || target === 'default-accounts' || accountTarget) {
        setScope((current) => (current === 'workspace' ? 'all' : current))
      }
      if (canManageWorkspace && workspaceTarget) {
        if (target === 'oauth-microsoft' || target === 'oauth-google') {
          setRepairTarget({ provider: target === 'oauth-microsoft' ? 'microsoft' : 'google' })
        }
        setWorkspaceConnectionsMounted(true)
        setWorkspaceConnectionsOpen(true)
      }
      if (canManageWorkspace && target === 'ai-models') {
        setModelSettingsMounted(true)
        setModelSettingsOpen(true)
      }
      window.requestAnimationFrame(() =>
        window.requestAnimationFrame(() => {
          const element = document.getElementById(target)
          if (accountTarget && element instanceof HTMLDetailsElement) {
            element.open = true
            element.querySelector('summary')?.focus()
          }
          if (!target.startsWith('oauth-')) element?.scrollIntoView({ block: 'start' })
        })
      )
    }
    openDeepLink()
    // A second click after collapsing the same section does not fire hashchange.
    const reopen = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return
      const href = event.target.closest('a')?.getAttribute('href')
      if (href?.startsWith('#oauth-') && href === window.location.hash) openDeepLink()
    }
    window.addEventListener('click', reopen)
    window.addEventListener('hashchange', openDeepLink)
    return () => {
      window.removeEventListener('click', reopen)
      window.removeEventListener('hashchange', openDeepLink)
    }
  }, [canManageWorkspace, accountSummary?.state, accountSummary?.count])

  const selectTab = (next: Tab) => {
    setTab(next)
    const hash = {
      overview: 'overview',
      communication: 'mail-calendar-chat',
      business: 'plugins',
      ai: 'ai-providers',
      custom: 'custom-apis',
    }[next]
    window.history.replaceState(null, '', `#${hash}`)
  }
  const scopeBadge = (personal = false) => (
    <Badge size="xs" icon={personal ? 'navigation.profile' : 'entity.company'}>
      {t(personal ? 'scope.onlyYou' : 'scope.workspaceAdmin')}
    </Badge>
  )
  const manageButton = (id: Tab) => (
    <Button
      variant="neutral"
      size="xs"
      trailingIcon="navigation.forward"
      onClick={() => selectTab(id)}
    >
      {d(id === 'business' ? 'browse' : 'manage')}
    </Button>
  )
  const tabCount = (id: Tab): number | null => {
    if (id === 'communication') {
      if (!showPersonal) return 0
      return accountSummary?.state === 'ready' ? accountSummary.count : null
    }
    if (id === 'ai') {
      if (!showWorkspace) return 0
      return aiProviders !== null && searchSummary.state === 'ready' ? aiProviders.length + 2 : null
    }
    if (id === 'custom') return customCount
    if (id === 'business') return showWorkspace ? pluginCount : 0
    return null
  }
  const searchConnected = searchSummary.state === 'ready' && searchSummary.connected === true

  return (
    <SettingsPageFrame
      title={t('page.title')}
      description={d('description')}
      actions={
        <SegmentedControl
          semantics="group"
          size="compact"
          label={d('scopeLabel')}
          value={scope}
          onValueChange={(value) => setScope(value as Scope)}
          options={SCOPES.map(({ id, icon }) => ({ value: id, icon, label: d(`scope.${id}`) }))}
        />
      }
    >
      <Suspense fallback={null}>
        <IntegrationCallbackBanner
          canManage={tenantLoading ? undefined : canManageWorkspace}
          onSecretInvalid={setSecretIssue}
          missing={missingApp}
          rejectedProviders={rejectedProviders}
          rotatedProviders={rotatedProviders}
          syncingProviders={accountSummary?.syncingProviders}
        />
      </Suspense>

      <Tabs value={tab} onValueChange={(value) => selectTab(value as Tab)} size="xs">
        <TabsList aria-label={d('categories')}>
          {TABS.map(({ id, icon }) => {
            const count = tabCount(id)
            return (
              <TabsTrigger
                key={id}
                value={id}
                id={`integration-tab-${id}`}
                aria-controls={`integration-panel-${id}`}
                onClick={() => selectTab(id)}
              >
                <span className={styles.tabLabel}>
                  <SaraIcon name={icon} size="sm" decorative />
                  {d(`tabs.${id}`)}
                  {count !== null ? <span className={styles.tabCount}>{count}</span> : null}
                </span>
              </TabsTrigger>
            )
          })}
        </TabsList>
      </Tabs>

      <div
        id={`integration-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`integration-tab-${tab}`}
        tabIndex={0}
        className={styles.panel}
      >
        <div className={overview ? styles.overview : styles.stack}>
          <HubPanel
            framed={overview}
            hidden={!showPersonal || (!overview && tab !== 'communication')}
            icon="entity.email"
            title={d('tabs.communication')}
            description={d('accountsOverview')}
            action={manageButton('communication')}
          >
            <div
              id="your-accounts"
              data-attention={
                accountSummary?.state === 'ready' &&
                accountSummary.providersWithCredentialIssues +
                  accountSummary.providersWithStaleSync >
                  0
                  ? 'true'
                  : undefined
              }
              className={styles.anchor}
            >
              <IntegrationSettings
                mode="account"
                presentation={overview ? 'overview' : 'settings'}
                header={
                  overview ? undefined : (
                    <>
                      <h2 className={styles.sectionTitle}>{t('sections.yourAccounts.title')}</h2>
                      {scopeBadge(true)}
                    </>
                  )
                }
                onAccountStatus={setAccountSummary}
                canManageWorkspaceCredentials={canManageWorkspace}
                applicationIssue={missingApp}
                rejectedProviders={rejectedProviders}
                rotatedProviders={rotatedProviders}
                applicationsVisible={workspaceConnectionsOpen && showWorkspace}
                onMissingApplication={(provider) => {
                  setMissingApp(provider)
                  window.location.hash = 'connection-result'
                }}
              />
            </div>
          </HubPanel>
          {canManageWorkspace ? (
            <>
              <HubPanel
                id="business-apps"
                framed={overview}
                hidden={!showWorkspace || (!overview && tab !== 'business')}
                icon="entity.work"
                title={d('tabs.business')}
                description={d('business.subtitle')}
                action={manageButton('business')}
              >
                <IntegrationConnections
                  kind="business"
                  overview={overview}
                  onCount={setPluginCount}
                />
              </HubPanel>
              <HubPanel
                framed
                hidden={!showWorkspace || !overview}
                icon="entity.aiModel"
                title={d('tabs.ai')}
                description={d('aiOverview')}
                action={manageButton('ai')}
              >
                {(['ai-providers', 'web-search', 'ai-models'] as const).map((id) => (
                  <a key={id} href={`#${id}`} className={styles.row}>
                    <span className={styles.mark}>
                      <SaraIcon name="entity.aiModel" size="md" decorative />
                    </span>
                    <span className={styles.rowText}>
                      <span className={styles.rowTitle}>{d(`aiLinks.${id}`)}</span>
                      {id === 'ai-providers' && aiProviders?.length ? (
                        <span className={styles.rowDetail}>
                          {aiProviders.map((provider) => provider.name).join(' · ')}
                        </span>
                      ) : null}
                      {id === 'web-search' && searchSummary.state === 'ready' ? (
                        <span className={styles.rowDetail}>
                          {searchSummary.provider === 'auto'
                            ? d('searchOverview.auto')
                            : searchT(`routing.options.${searchSummary.provider}.title`)}
                        </span>
                      ) : null}
                      {id === 'web-search' && searchSummary.state === 'loading' ? (
                        <Skeleton size="xs" className={styles.skeletonDetail} />
                      ) : null}
                    </span>
                    {id === 'ai-providers' && aiProviders !== null ? (
                      <StatusDot className={styles.stateEnd} tone="success">
                        {d('aiKeyCount', { count: aiProviders.length })}
                      </StatusDot>
                    ) : null}
                    {id === 'web-search' && searchSummary.state !== 'loading' ? (
                      <StatusDot
                        className={styles.stateEnd}
                        tone={searchConnected ? 'success' : 'neutral'}
                      >
                        {d(
                          searchSummary.state === 'ready'
                            ? searchSummary.connected === true
                              ? 'searchOverview.connected'
                              : searchSummary.connected === false
                                ? 'searchOverview.disconnected'
                                : 'searchOverview.unknown'
                            : `searchOverview.${searchSummary.state}`
                        )}
                      </StatusDot>
                    ) : null}
                    <span className={styles.rowIcon}>
                      <SaraIcon name="navigation.forward" size="xs" decorative />
                    </span>
                  </a>
                ))}
              </HubPanel>
            </>
          ) : null}
          <HubPanel
            id="custom-apis"
            framed={overview}
            hidden={!overview && tab !== 'custom'}
            icon="entity.code"
            title={d('tabs.custom')}
            description={d('custom.subtitle')}
            action={manageButton('custom')}
          >
            <IntegrationConnections
              kind="custom"
              overview={overview}
              scope={scope}
              onCount={setCustomCount}
            />
          </HubPanel>
        </div>

        {tenantLoading ? (
          <Card flush className={styles.notice} aria-busy="true">
            <div className={styles.skeletonRow}>
              <div className={styles.skeletonLines}>
                <Skeleton size="sm" className={styles.skeletonTitle} />
                <Skeleton size="xs" className={styles.skeletonDetail} />
              </div>
            </div>
          </Card>
        ) : tenantUnavailable ? (
          <Alert
            tone="warning"
            icon="status.warning"
            className={styles.notice}
            description={t('workspaceAccess.unavailable')}
          >
            <Button variant="neutral" size="sm" onClick={() => void loadTenantAccess()}>
              {t('workspaceAccess.retry')}
            </Button>
          </Alert>
        ) : !canManageWorkspace ? (
          <Alert
            className={styles.notice}
            icon="status.info"
            description={t('workspaceAccess.member')}
          />
        ) : null}
        {canManageWorkspace ? (
            <section hidden={tab !== 'communication' || !showWorkspace} className={styles.section}>
              <Accordion
                type="single"
                collapsible
                variant="card"
                value={workspaceConnectionsOpen ? 'open' : ''}
                onValueChange={(value) => {
                  setWorkspaceConnectionsOpen(value === 'open')
                  if (value === 'open') setWorkspaceConnectionsMounted(true)
                }}
              >
                <AccordionItem value="open" id="workspace-connections" className={styles.anchor}>
                  <AccordionTrigger description={t('sections.workspaceConnections.description')}>
                    <span className={styles.foldTitle}>
                      <span className={styles.sectionTitle}>{t('sections.workspaceConnections.title')}</span>
                      {scopeBadge()}
                      {!workspaceConnectionsOpen && rejectedProviders.map((provider) => (
                        <Badge key={provider} size="xs" tone="danger">
                          {t('sections.workspaceConnections.rejected', { provider: t(`callback.providers.${provider}`) })}
                        </Badge>
                      ))}
                    </span>
                  </AccordionTrigger>
                  {workspaceConnectionsMounted ? (
                    <AccordionContent forceMount hidden={!workspaceConnectionsOpen}>
                      <div className={styles.stackTight}>
                        <WorkspaceOAuthApplications
                          repairTarget={repairTarget}
                          rejectedProviders={rejectedProviders}
                          reconnectAccounts={accountSummary?.reconnectAccounts}
                          onConnect={accountSummary?.connect}
                          onRotation={(provider) => {
                            setRotatedProviders((current) => current.includes(provider) ? current : [...current, provider])
                            if (provider === missingApp) setMissingApp(null)
                          }}
                        />
                        <IntegrationSettings mode="workspace" />
                      </div>
                    </AccordionContent>
                  ) : null}
                </AccordionItem>
              </Accordion>
            </section>
        ) : null}
        <div hidden={tab !== 'communication' || !showPersonal} className={styles.section}>
          <div className={styles.sectionHead}>
            <h2 className={styles.sectionTitle}>{t('sections.defaults.title')}</h2>
            {scopeBadge(true)}
            {defaultsSummary?.state === 'ready' && defaultsSummary.unavailable > 0 ? (
              <InfoPopover
                label={t('summary.defaultsInfoLabel')}
                reason={t('summary.defaultsIssues', { unavailable: defaultsSummary.unavailable })}
              />
            ) : null}
          </div>
          <div
            id="default-accounts"
            data-attention={
              defaultsSummary?.state === 'ready' && defaultsSummary.unavailable > 0
                ? 'true'
                : undefined
            }
            className={styles.anchor}
          >
            <DefaultIntegrationAccounts onStatus={setDefaultsSummary} />
          </div>
        </div>

        {canManageWorkspace ? (
          <>
            <section hidden={tab !== 'ai' || !showWorkspace}>
              <div className={styles.stack}>
                <div id="ai-providers" className={styles.anchor}>
                  <div className={styles.sectionHead}>
                    <h2 className={styles.sectionTitle}>{t('sections.aiProviders.title')}</h2>
                    {scopeBadge()}
                    <p className={styles.sectionText}>{t('sections.aiProviders.description')}</p>
                  </div>
                  <ApiKeysSettingsContent
                    showDefaultModelCard={false}
                    onProviderSummary={setAiProviders}
                  />
                </div>
                <SearchSettings onSummary={setSearchSummary} />
                <Accordion
                  type="single"
                  collapsible
                  variant="card"
                  value={modelSettingsOpen ? 'open' : ''}
                  onValueChange={(value) => {
                    setModelSettingsOpen(value === 'open')
                    if (value === 'open') setModelSettingsMounted(true)
                  }}
                >
                  <AccordionItem value="open" id="ai-models" className={styles.anchor}>
                    <AccordionTrigger description={t('sections.aiModels.description')}>
                      <span className={styles.foldTitle}>
                        {t('sections.aiModels.title')}
                        {scopeBadge()}
                      </span>
                    </AccordionTrigger>
                    {modelSettingsMounted ? (
                      <AccordionContent forceMount hidden={!modelSettingsOpen}>
                        <AIRuntimeModelSettingsPanel surface="integrations" />
                      </AccordionContent>
                    ) : null}
                  </AccordionItem>
                </Accordion>
                <ProviderEgressPolicySection />
              </div>
            </section>
          </>
        ) : null}
        {(scope === 'mine' && ['business', 'ai'].includes(tab)) ||
        (scope === 'workspace' && !canManageWorkspace && !tenantLoading) ? (
          <Card>
            <StateNotice
              kind="filteredEmpty"
              message={d('scopeEmpty')}
              action={{ label: d('showAll'), onAction: () => setScope('all') }}
            />
          </Card>
        ) : null}
      </div>
      <footer className={styles.footer}>
        <Button
          asChild
          variant="ghost"
          appearance="link"
          flush
          size="sm"
          leadingIcon="navigation.activity"
        >
          <Link href="/operations">{t('processingLog')}</Link>
        </Button>
      </footer>
    </SettingsPageFrame>
  )
}
