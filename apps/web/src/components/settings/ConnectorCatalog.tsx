'use client'

import { integrationError } from './integration-request-error'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Card,
  Field,
  Input,
  Label,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  Textarea,
  useToast,
} from '@/design-system'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import {
  createManagedConnection,
  listManagedConnections,
  listPublishedConnectors,
  testManagedConnection,
  trashManagedConnection,
  restoreManagedConnection,
  startConnectorOAuth,
  mapLegacyConnections,
  publishCustomConnector,
  type ConnectorCatalogPage,
  type ManagedConnection,
  type ManagedConnectionPage,
  type PublishedConnector,
} from '@/lib/api/connectors'
import { WorkspaceOAuthApplications } from './WorkspaceOAuthApplications'
import { ConnectionDeleteDialog } from './ConnectionDeleteDialog'
import { useConnectionTrash } from './useConnectionTrash'
import { isWorkspaceAdminTenant } from './settings-route-policy'
import { IntegrationProviderMark } from './IntegrationProviderMark'
import styles from './IntegrationsHub.module.css'

// Only the connector profiles supported by the existing Core OAuth flow are offered here.
const CONNECTOR_OAUTH_BASE_URLS = {
  pipedrive: 'https://api.pipedrive.com',
  hubspot: 'https://api.hubapi.com',
} as const

type ConnectorOAuthProvider = keyof typeof CONNECTOR_OAUTH_BASE_URLS
const CONNECTOR_OAUTH_PROVIDERS = Object.keys(CONNECTOR_OAUTH_BASE_URLS) as ConnectorOAuthProvider[]

function isConnectorOAuthProvider(key: string | null | undefined): key is ConnectorOAuthProvider {
  return key === 'pipedrive' || key === 'hubspot'
}

/** Catalog and connection actions share the existing Core owners and technical editor. */
export function ConnectorCatalog({
  scope = 'all',
  allowPublishing = false,
}: {
  scope?: 'all' | 'mine' | 'workspace'
  allowPublishing?: boolean
}) {
  const t = useTranslations('settings.connectorCatalog')
  const errors = useTranslations('settings.integrationErrors')
  const { toast } = useToast()
  const [catalog, setCatalog] = useState<ConnectorCatalogPage | null>(null)
  const [connections, setConnections] = useState<ManagedConnectionPage | null>(null)
  const loadGeneration = useRef(0)
  const [mappingCursor, setMappingCursor] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<ManagedConnection | null>(null)
  const [view, setView] = useState<'active' | 'trash'>('active')
  const [catalogScope, setCatalogScope] = useState<'all' | 'mine' | 'workspace'>('all')
  const effectiveScope = allowPublishing ? catalogScope : scope
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [canManageWorkspace, setCanManageWorkspace] = useState(false)
  const [selected, setSelected] = useState<PublishedConnector | null>(null)
  const [profileIndex, setProfileIndex] = useState(0)
  const [ownerScope, setOwnerScope] = useState<'user' | 'tenant'>('user')
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [secret, setSecret] = useState('')
  const [manifestText, setManifestText] = useState('')
  const [publishError, setPublishError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current
    setError(null)
    try {
      const [published, current] = await Promise.all([
        listPublishedConnectors(),
        listManagedConnections(null, view === 'trash' ? 'trash' : undefined),
      ])
      if (generation !== loadGeneration.current) return
      setCatalog(published)
      setConnections(current)
    } catch (cause) {
      if (generation === loadGeneration.current) setError(cause)
    }
  }, [view])
  useEffect(() => {
    const openTrash = () => {
      if (window.location.hash === '#connection-trash') setView('trash')
    }
    openTrash()
    window.addEventListener('hashchange', openTrash)
    return () => {
      window.removeEventListener('hashchange', openTrash)
    }
  }, [])
  const showUndo = useConnectionTrash(load)
  useEffect(() => {
    setConnections(null)
    void load()
  }, [load])
  useEffect(() => {
    let active = true
    void getCurrentTenant()
      .then((tenant) => {
        if (active) setCanManageWorkspace(isWorkspaceAdminTenant(tenant))
      })
      .catch(() => {
        if (active) setCanManageWorkspace(false)
      })
    return () => {
      active = false
    }
  }, [])

  async function loadMore(kind: 'catalog' | 'connections') {
    setBusy(kind)
    try {
      if (kind === 'catalog' && catalog?.next_cursor) {
        const page = await listPublishedConnectors(catalog.next_cursor)
        setCatalog({ ...page, items: [...catalog.items, ...page.items] })
      } else if (kind === 'connections' && connections?.page.next_cursor) {
        const page = await listManagedConnections(
          connections.page.next_cursor,
          view === 'trash' ? 'trash' : undefined
        )
        setConnections({ ...page, items: [...connections.items, ...page.items] })
      }
    } catch {
      toast({ title: t('loadFailed'), variant: 'destructive' })
    } finally {
      setBusy(null)
    }
  }

  function openConnectionForm(definition: PublishedConnector) {
    setSelected(definition)
    setProfileIndex(0)
    setName('')
    setBaseUrl('')
    setSecret('')
    const scopes = definition.supported_owner_scopes ?? ['tenant']
    const firstProfile = definition.auth_profiles.filter(
      (profile) =>
        profile.kind !== 'oauth2' ||
        (isConnectorOAuthProvider(definition.connector_key) &&
          profile.provider_profile === definition.connector_key &&
          canManageWorkspace)
    )[0]
    setOwnerScope(
      firstProfile?.kind !== 'oauth2' && scopes.includes('user') && scope !== 'workspace'
        ? 'user'
        : 'tenant'
    )
  }

  async function create(event: FormEvent) {
    event.preventDefault()
    const profile = selected?.auth_profiles.filter(
      (profile) =>
        profile.kind !== 'oauth2' ||
        (isConnectorOAuthProvider(selected?.connector_key) &&
          profile.provider_profile === selected?.connector_key &&
          canManageWorkspace)
    )[profileIndex]
    if (!selected || !profile) return
    const oauth = profile.kind === 'oauth2'
    if (oauth && (!isConnectorOAuthProvider(selected.connector_key) || ownerScope !== 'tenant'))
      return
    setBusy('create')
    try {
      const { item } = await createManagedConnection({
        connector_key: selected.connector_key,
        definition_revision_id: selected.id,
        scope_type: ownerScope,
        display_name: name.trim(),
        base_url:
          oauth && isConnectorOAuthProvider(selected.connector_key)
            ? CONNECTOR_OAUTH_BASE_URLS[selected.connector_key]
            : baseUrl.trim(),
        auth_mode: profile.kind === 'oauth2' ? 'bearer' : profile.kind,
        ...(profile.header_name ? { auth_header_name: profile.header_name } : {}),
        ...(profile.query_parameter ? { auth_query_param_name: profile.query_parameter } : {}),
        ...(!oauth && secret.trim() ? { api_key: secret.trim() } : {}),
      })
      setSecret('')
      setSelected(null)
      if (oauth) {
        const { url } = await startConnectorOAuth(selected.connector_key, item.id)
        window.location.assign(url)
        return
      }
      toast({ title: t('created'), description: t('createdHint') })
      await load()
      document.getElementById(`managed-connection-${item.id}`)?.scrollIntoView({ block: 'nearest' })
    } catch (cause) {
      await load()
      toast({
        title: t('createFailed'),
        description: integrationError(errors, cause),
        variant: 'destructive',
      })
    } finally {
      setBusy(null)
    }
  }

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPublishError(null)
    let manifest: unknown
    try {
      manifest = JSON.parse(manifestText)
    } catch {
      setPublishError(t('publishInvalidJson'))
      return
    }
    setBusy('publish')
    try {
      const result = await publishCustomConnector(manifest)
      setManifestText('')
      await load()
      toast({
        title: t('publishedSuccessfully', {
          connector: result.definition.connector_key,
          version: result.definition.version,
        }),
        description: t('publishSuccessHint'),
      })
    } catch (cause) {
      setPublishError(integrationError(errors, cause, t('publishFailed')))
    } finally {
      setBusy(null)
    }
  }

  async function test(connection: ManagedConnection) {
    setBusy(connection.id)
    try {
      const result = await testManagedConnection(connection.id)
      toast({
        title: result.ok ? t('verified') : t('verificationIncomplete'),
        description: result.ok ? undefined : integrationError(errors, { code: result.error_code }),
      })
      await load()
    } catch (cause) {
      toast({
        title: t('testFailed'),
        description: integrationError(errors, cause),
        variant: 'destructive',
      })
    } finally {
      setBusy(null)
    }
  }

  async function mapLegacy() {
    setBusy('mapping')
    try {
      const result = await mapLegacyConnections(mappingCursor)
      setMappingCursor(result.has_more ? result.next_cursor : null)
      await load()
      toast({
        title: t('mapped'),
        description: t('mappingResult', { count: result.mapped, remaining: result.remaining }),
      })
    } catch (cause) {
      toast({
        title: t('mappingFailed'),
        description: integrationError(errors, cause),
        variant: 'destructive',
      })
    } finally {
      setBusy(null)
    }
  }

  async function connectOAuth(connection: ManagedConnection) {
    if (
      !isConnectorOAuthProvider(connection.connector_key) ||
      connection.scope_type !== 'tenant' ||
      !canManageWorkspace
    )
      return
    setBusy(connection.id)
    try {
      const { url } = await startConnectorOAuth(connection.connector_key, connection.id)
      window.location.assign(url)
    } catch (cause) {
      toast({
        title: t('oauthFailed'),
        description: integrationError(errors, cause),
        variant: 'destructive',
      })
      setBusy(null)
    }
  }

  async function remove(connection: ManagedConnection) {
    setBusy(connection.id)
    try {
      const result = await trashManagedConnection(connection)
      showUndo(result)
      await load()
    } catch (cause) {
      toast({
        title: t('deleteFailed'),
        description: integrationError(errors, cause),
        variant: 'destructive',
      })
    } finally {
      setBusy(null)
    }
  }

  async function restore(connection: ManagedConnection) {
    setBusy(connection.id)
    try {
      await restoreManagedConnection(connection.id, connection.config_revision)
      await load()
      toast({ title: t('restored'), description: t('restoreHint') })
    } catch (cause) {
      toast({
        title: t('restoreFailed'),
        description: integrationError(errors, cause),
        variant: 'destructive',
      })
    } finally {
      setBusy(null)
    }
  }

  const profiles =
    selected?.auth_profiles.filter(
      (profile) =>
        profile.kind !== 'oauth2' ||
        (isConnectorOAuthProvider(selected?.connector_key) &&
          profile.provider_profile === selected?.connector_key &&
          canManageWorkspace)
    ) ?? []
  const selectedOAuth = profiles[profileIndex]?.kind === 'oauth2'
  const visibleConnections =
    connections?.items.filter(
      (item) =>
        item.provider === null &&
        (view === 'trash' || Boolean(item.connector_definition_revision_id)) &&
        (effectiveScope === 'all' ||
          item.scope_type === (effectiveScope === 'mine' ? 'user' : 'tenant'))
    ) ?? []
  const capabilityLabel = (id: string) => {
    const labels: Record<string, string> = {
      'crm.contact.search': t('contactSearch'),
      'crm.contact.read': t('contactRead'),
      'crm.interaction.search': t('interactionSearch'),
      'crm.deal.search': t('dealSearch'),
      'crm.deal.read': t('dealRead'),
    }
    return labels[id] ?? id
  }
  const connectorLabel = (key: string) =>
    isConnectorOAuthProvider(key) ? t(`providers.${key}`) : key

  return (
    <section className={styles.stackTight} aria-label={t('title')}>
      <ConnectionDeleteDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
        onConfirm={() => {
          if (deleting) void remove(deleting)
        }}
      />
      <div className={styles.headRow}>
        <div className={styles.headText}>
          <h2 className={styles.sectionTitle}>{t('title')}</h2>
          <p className={styles.sectionText}>{t('description')}</p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          className={styles.edgeButton}
          icon="action.refresh"
          onClick={() => void load()}
          aria-label={t('refresh')}
          title={t('refresh')}
        />
      </div>
      {allowPublishing ? (
        <div className={styles.actions}>
          <Label htmlFor="connector-catalog-owner-scope">{t('owner')}</Label>
          <div className={styles.inlineSelect}>
            <Select
              value={catalogScope}
              onValueChange={(value) => setCatalogScope(value as 'all' | 'mine' | 'workspace')}
            >
              <SelectTrigger id="connector-catalog-owner-scope" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('allAccounts')}</SelectItem>
                <SelectItem value="mine">{t('personal')}</SelectItem>
                <SelectItem value="workspace">{t('workspace')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      ) : null}
      {error ? (
        <Card>
          <StateNotice
            kind="error"
            message={integrationError(errors, error, t('loadFailed'))}
            action={{ label: t('retry'), onAction: () => void load() }}
          />
        </Card>
      ) : !catalog || !connections ? (
        <Card flush aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className={styles.skeletonRow}>
              <Skeleton size="md" className={styles.skeletonMark} />
              <div className={styles.skeletonLines}>
                <Skeleton size="sm" className={styles.skeletonTitle} />
                <Skeleton size="xs" className={styles.skeletonDetail} />
              </div>
              <Skeleton size="md" className={styles.skeletonState} />
            </div>
          ))}
        </Card>
      ) : (
        <>
          <PanelCard flush as="h3" title={t('published')}>
            {catalog.items.length === 0 ? (
              <div className={styles.inset}>
                <StateNotice kind="empty" message={t('emptyCatalog')} />
              </div>
            ) : (
              catalog.items.map((definition) => (
                <div key={definition.id} className={styles.row}>
                  <IntegrationProviderMark
                    provider={definition.connector_key}
                    label={definition.connector_key}
                  />
                  <div className={styles.rowText}>
                    <p className={styles.rowTitle}>
                      {connectorLabel(definition.connector_key)}{' '}
                      <small>· {definition.version}</small>
                    </p>
                    <p className={styles.rowDetail}>
                      {definition.capabilities.length
                        ? definition.capabilities
                            .map((capability) => capability.id)
                            .filter((id, index, ids) => ids.indexOf(id) === index)
                            .map(capabilityLabel)
                            .join(' · ')
                        : t('noCapabilities')}
                    </p>
                  </div>
                  <Button
                    variant="neutral"
                    size="xs"
                    leadingIcon="action.create"
                    disabled={
                      !(definition.supported_owner_scopes ?? ['tenant']).some(
                        (value) => value === 'user' || canManageWorkspace
                      )
                    }
                    onClick={() => openConnectionForm(definition)}
                  >
                    {t('connect')}
                  </Button>
                </div>
              ))
            )}
            {catalog.has_more ? (
              <div className={styles.insetRow}>
                <Button
                  variant="neutral"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void loadMore('catalog')}
                >
                  {t('moreCatalog')}
                </Button>
              </div>
            ) : null}
          </PanelCard>
          {allowPublishing && canManageWorkspace ? (
            <Accordion type="single" collapsible variant="card">
              <AccordionItem value="publish-connector">
                <AccordionTrigger description={t('publishHint')}>
                  {t('publishTitle')}
                </AccordionTrigger>
                <AccordionContent>
                  <form
                    method="post"
                    autoComplete="off"
                    onSubmit={(event) => void publish(event)}
                    className={styles.form}
                  >
                    <Field
                      label={t('publishManifest')}
                      description={t('publishImmutable')}
                      error={publishError}
                    >
                      <Textarea
                        id="connector-definition-manifest"
                        name="connector-definition-manifest"
                        value={manifestText}
                        onChange={(event) => {
                          setManifestText(event.target.value)
                          setPublishError(null)
                        }}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        required
                        rows={6}
                        disabled={busy !== null}
                      />
                    </Field>
                    <div className={styles.actions}>
                      <Button
                        type="submit"
                        size="sm"
                        loading={busy === 'publish'}
                        disabled={busy !== null || !manifestText.trim()}
                      >
                        {t('publishAction')}
                      </Button>
                    </div>
                  </form>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          ) : null}
          {selected ? (
            <PanelCard
              size="lg"
              as="h3"
              title={t('createTitle', { connector: connectorLabel(selected.connector_key) })}
              actions={
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  icon="action.close"
                  disabled={busy === 'create'}
                  aria-label={t('close')}
                  onClick={() => {
                    setSelected(null)
                    setSecret('')
                  }}
                />
              }
            >
              <form
                method="post"
                onSubmit={(event) => void create(event)}
                autoComplete="off"
                className={styles.form}
              >
                {profiles.length ? (
                  <>
                    <div className={styles.fields}>
                      <Field label={t('name')}>
                        <Input
                          id="managed-connector-label"
                          name="integration-connection-label"
                          autoComplete="off"
                          required
                          maxLength={160}
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                        />
                      </Field>
                      <div className={styles.fieldStack}>
                        <Label htmlFor="managed-connector-owner">{t('owner')}</Label>
                        <Select
                          value={ownerScope}
                          onValueChange={(value) => setOwnerScope(value as 'user' | 'tenant')}
                        >
                          <SelectTrigger id="managed-connector-owner" fill>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {(selected.supported_owner_scopes ?? ['tenant'])
                              .filter(
                                (value) =>
                                  (!selectedOAuth || value === 'tenant') &&
                                  (value === 'user' || canManageWorkspace)
                              )
                              .map((value) => (
                                <SelectItem key={value} value={value}>
                                  {t(value === 'user' ? 'personal' : 'workspace')}
                                </SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                      </div>
                      {!selectedOAuth ? (
                        <Field label={t('baseUrl')}>
                          <Input
                            id="managed-connector-url"
                            name="integration-api-origin"
                            type="url"
                            autoComplete="off"
                            required
                            pattern="https://.*"
                            value={baseUrl}
                            onChange={(event) => setBaseUrl(event.target.value)}
                          />
                        </Field>
                      ) : null}
                      <div className={styles.fieldStack}>
                        <Label htmlFor="managed-connector-auth">{t('authentication')}</Label>
                        <Select
                          value={String(profileIndex)}
                          onValueChange={(value) => {
                            const index = Number(value)
                            setProfileIndex(index)
                            setSecret('')
                            if (profiles[index]?.kind === 'oauth2') setOwnerScope('tenant')
                          }}
                        >
                          <SelectTrigger id="managed-connector-auth" fill>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {profiles.map((profile, index) => (
                              <SelectItem key={index} value={String(index)}>
                                {t(profile.kind)}
                                {profile.header_name || profile.query_parameter
                                  ? ` · ${profile.header_name ?? profile.query_parameter}`
                                  : ''}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      {!selectedOAuth ? (
                        <Field
                          className={styles.fieldWide}
                          label={t('secret')}
                          description={t('secretHint')}
                        >
                          <Input
                            id="managed-connector-secret"
                            name="integration-api-secret"
                            type="password"
                            autoComplete="new-password"
                            data-1p-ignore
                            data-lpignore="true"
                            value={secret}
                            onChange={(event) => setSecret(event.target.value)}
                          />
                        </Field>
                      ) : null}
                    </div>
                    {ownerScope === 'user' ? (
                      <p className={styles.rowDetail}>{t('personalProjectionPending')}</p>
                    ) : null}
                    <div className={`${styles.actions} ${styles.actionsEnd}`}>
                      <Button
                        type="submit"
                        size="sm"
                        loading={busy === 'create'}
                        disabled={
                          busy !== null ||
                          !name.trim() ||
                          (!selectedOAuth && !baseUrl.trim()) ||
                          (ownerScope === 'tenant' && !canManageWorkspace)
                        }
                      >
                        {t(selectedOAuth ? 'oauthConnect' : 'create')}
                      </Button>
                    </div>
                  </>
                ) : (
                  <StateNotice kind="empty" message={t('oauthOnly')} />
                )}
              </form>
            </PanelCard>
          ) : null}
          <PanelCard
            flush
            as="h3"
            titleId="connection-trash"
            title={t(view === 'trash' ? 'trash' : 'connections')}
            description={view === 'trash' ? t('trashHint') : undefined}
            actions={
              <Button
                variant="neutral"
                size="xs"
                disabled={busy !== null}
                onClick={() => setView(view === 'trash' ? 'active' : 'trash')}
              >
                {t(view === 'trash' ? 'showActive' : 'showTrash')}
              </Button>
            }
          >
            {visibleConnections.length === 0 ? (
              <div className={styles.inset}>
                <StateNotice
                  kind="empty"
                  message={t(
                    view === 'trash'
                      ? connections.page.has_more
                        ? 'emptyTrashPage'
                        : 'emptyTrash'
                      : connections.page.has_more
                        ? 'noneOnPage'
                        : 'emptyConnections'
                  )}
                />
              </div>
            ) : (
              visibleConnections.map((connection) => (
                <div
                  id={`managed-connection-${connection.id}`}
                  key={connection.id}
                  className={`${styles.row} ${styles.rowWrap}`}
                >
                  <IntegrationProviderMark
                    provider={connection.connector_key ?? ''}
                    label={connection.display_name ?? connection.connector_key ?? ''}
                  />
                  <div className={styles.rowTextWide}>
                    <p className={styles.rowTitle}>
                      {connection.display_name ?? connection.connector_key}
                    </p>
                    <p className={styles.rowDetail}>
                      {t(connection.scope_type === 'user' ? 'personal' : 'workspace')} ·{' '}
                      {connection.connector_key} · {t(`lifecycle.${connection.lifecycle}`)}
                    </p>
                    {view === 'trash' && connection.deletion ? (
                      <p className={styles.rowDetail}>
                        {t('trashDates', {
                          deleted: connection.deletion.deleted_at ?? '—',
                          purge: connection.deletion.purge_at ?? '—',
                        })}
                      </p>
                    ) : null}
                  </div>
                  <div className={styles.actions}>
                    {view === 'trash' ? (
                      <Button
                        variant="neutral"
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => void restore(connection)}
                      >
                        {t('restore')}
                      </Button>
                    ) : (
                      <>
                        <Button
                          variant="neutral"
                          size="xs"
                          loading={busy === connection.id}
                          disabled={
                            busy !== null ||
                            (connection.scope_type === 'tenant' && !canManageWorkspace)
                          }
                          onClick={() => void test(connection)}
                        >
                          {t('test')}
                        </Button>
                        {isConnectorOAuthProvider(connection.connector_key) &&
                        connection.scope_type === 'tenant' &&
                        canManageWorkspace ? (
                          <Button
                            variant="neutral"
                            size="xs"
                            disabled={busy !== null}
                            onClick={() => void connectOAuth(connection)}
                          >
                            {t('oauthConnect')}
                          </Button>
                        ) : null}
                        <Button asChild variant="neutral" size="xs" trailingIcon="action.expand">
                          <Link
                            href={`/connectors?account=${encodeURIComponent(connection.id)}#connection-editor`}
                          >
                            {t('details')}
                          </Link>
                        </Button>
                        {connection.scope_type === 'user' || canManageWorkspace ? (
                          <Button
                            variant="ghost"
                            tone="alert"
                            size="xs"
                            disabled={busy !== null}
                            onClick={() => setDeleting(connection)}
                          >
                            {t('delete')}
                          </Button>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
              ))
            )}
            {connections.page.has_more ? (
              <div className={styles.insetRow}>
                <StateNotice
                  kind="partial"
                  message={t('partialList')}
                  action={{
                    label: t('moreConnections'),
                    onAction: () => {
                      if (busy === null) void loadMore('connections')
                    },
                  }}
                />
              </div>
            ) : null}
          </PanelCard>
          {canManageWorkspace &&
          catalog.items.some(
            (item) =>
              isConnectorOAuthProvider(item.connector_key) &&
              item.auth_profiles.some(
                (profile) =>
                  profile.kind === 'oauth2' && profile.provider_profile === item.connector_key
              )
          ) ? (
            <Accordion type="single" collapsible variant="card">
              <AccordionItem value="connector-oauth-applications">
                <AccordionTrigger>{t('oauthApplication')}</AccordionTrigger>
                <AccordionContent>
                  <WorkspaceOAuthApplications providers={CONNECTOR_OAUTH_PROVIDERS} />
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          ) : null}
          {view === 'active' &&
          connections.compatibility &&
          connections.compatibility.unmapped_legacy_count > 0 ? (
            <div className={styles.actions}>
              <p className={styles.rowDetail}>
                {t('legacyHint', { count: connections.compatibility.unmapped_legacy_count })}{' '}
                <Link className={styles.inlineLink} href="/connectors#connection-editor">
                  {t('openEditor')}
                </Link>
              </p>
              {canManageWorkspace ? (
                <Button
                  variant="neutral"
                  size="xs"
                  disabled={busy !== null}
                  onClick={() => void mapLegacy()}
                >
                  {t('mapLegacy')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}
