'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { PluginListResponse } from '@sara/contracts'
import { listPlugins, PluginListRequestError } from '@/lib/api/plugins'
import { listUconnectorConnections, type UconnectorConnection } from '@/lib/api/uconnector'
import {
  Badge,
  Button,
  Card,
  SaraIcon,
  SearchField,
  Skeleton,
  StateNotice,
  StatusDot,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { cn } from '@/lib/utils'
import { ConnectorCatalog } from './ConnectorCatalog'
import { IntegrationProviderMark } from './IntegrationProviderMark'
import styles from './IntegrationsHub.module.css'

interface IntegrationConnectionsProps {
  kind: 'business' | 'custom'
  overview: boolean
  scope?: 'all' | 'mine' | 'workspace'
  onCount?: (count: number | null) => void
}

/** Read-only entry point; installation and API configuration keep their canonical owners. */
export function IntegrationConnections({
  kind,
  overview,
  scope = 'all',
  onCount,
}: IntegrationConnectionsProps) {
  const t = useTranslations('settings.integrationsPage.redesign')
  const [plugins, setPlugins] = useState<PluginListResponse | null>(null)
  const [connections, setConnections] = useState<UconnectorConnection[]>([])
  const [state, setState] = useState<'loading' | 'ready' | 'error' | 'forbidden'>('loading')
  const [query, setQuery] = useState('')
  const [loadingMore, setLoadingMore] = useState(false)
  const [pageError, setPageError] = useState(false)
  const isCustom = kind === 'custom'
  const href = isCustom ? '/connectors' : '/settings/plugins'

  const load = useCallback(async () => {
    setState('loading')
    onCount?.(null)
    try {
      if (kind === 'custom') {
        const items = await listUconnectorConnections()
        const visible = items.filter(
          (item) =>
            scope === 'all' ||
            (item.scope_type ?? 'tenant') === (scope === 'mine' ? 'user' : 'tenant')
        )
        setConnections(visible)
        onCount?.(visible.length)
      } else {
        const result = await listPlugins()
        setPlugins(result)
        // A paged result must never be presented as a complete count.
        onCount?.(result.page.next_cursor ? null : result.items.length)
      }
      setState('ready')
    } catch (error) {
      const forbidden = error instanceof PluginListRequestError && error.status === 403
      setState(forbidden ? 'forbidden' : 'error')
    }
  }, [kind, onCount, scope])

  useEffect(() => {
    void load()
  }, [load])

  const loadMore = async () => {
    if (!plugins?.page.next_cursor) return
    setLoadingMore(true)
    setPageError(false)
    try {
      const result = await listPlugins(undefined, plugins.page.next_cursor)
      const items = [...plugins.items, ...result.items]
      setPlugins({ ...result, items })
      onCount?.(result.page.next_cursor ? null : items.length)
    } catch {
      setPageError(true)
    } finally {
      setLoadingMore(false)
    }
  }

  const rows = isCustom
    ? connections
        .filter((connection) => overview || !connection.connector_definition_revision_id)
        .map((connection) => ({
          id: connection.id,
          name: connection.display_name,
          publisher: null,
          description: connection.base_url,
          accessLabel: connection.write_access
            ? t(connection.write_access.enabled ? 'custom.writeEnabled' : 'custom.readOnly')
            : null,
          status: t(`apiStatus.${connection.overall_status}`),
          healthy: connection.overall_status === 'connected',
          href: connection.canonical_account_id
            ? `/connectors?account=${encodeURIComponent(connection.canonical_account_id)}#connection-editor`
            : '/connectors',
        }))
    : (plugins?.items ?? []).map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        publisher: plugin.publisher,
        accessLabel: null,
        description: plugin.description || plugin.publisher,
        status: t(`pluginStatus.${plugin.installation?.state ?? 'available'}`),
        healthy: plugin.installation?.state === 'active',
        href: plugin.installation
          ? `/settings/plugins/${plugin.installation.id}`
          : '/settings/plugins',
      }))
  const visibleRows = overview
    ? rows
    : rows.filter((row) =>
        `${row.name} ${row.description}`.toLowerCase().includes(query.toLowerCase())
      )

  type Row = (typeof rows)[number]
  const stateWord = (row: Row) => (
    <StatusDot className={styles.stateEnd} tone={row.healthy ? 'success' : 'neutral'}>
      {row.status}
    </StatusDot>
  )
  const listRow = (row: Row) => (
    <Link key={row.id} href={row.href} className={styles.row}>
      {isCustom ? (
        <IntegrationProviderMark provider={row.name} label={row.name} baseUrl={row.description} />
      ) : (
        <span className={styles.mark}>
          <SaraIcon name="entity.work" size="md" decorative />
        </span>
      )}
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>{row.name}</span>
        <span
          title={row.description}
          className={cn(styles.rowDetail, isCustom ? styles.oneLine : styles.clamp)}
        >
          {row.description}
        </span>
      </span>
      {stateWord(row)}
      {!overview ? (
        <span className={styles.rowIcon}>
          <SaraIcon name="navigation.chevronRight" size="sm" decorative />
        </span>
      ) : null}
    </Link>
  )
  const tile = (row: Row) => (
    <Card key={row.id} size="sm">
      <Link href={row.href} className={styles.tile}>
        <span className={styles.tileHead}>
          <span className={styles.mark}>
            <SaraIcon name="entity.work" size="md" decorative />
          </span>
          <span className={styles.rowText}>
            <span className={styles.rowTitle}>{row.name}</span>
            <span className={styles.rowDetail}>{row.publisher}</span>
          </span>
        </span>
        <span title={row.description} className={cn(styles.rowDetail, styles.clamp)}>
          {row.description}
          {row.accessLabel ? ` · ${row.accessLabel}` : ''}
        </span>
        <span className={styles.tileFoot}>
          {stateWord(row)}
          <Badge size="xs" tone="info" icon="entity.company">
            {t('scope.workspace')}
          </Badge>
        </span>
      </Link>
    </Card>
  )

  const skeleton = Array.from({ length: 3 }, (_, index) => (
    <div key={index} className={styles.skeletonRow}>
      <Skeleton size="md" className={styles.skeletonMark} />
      <div className={styles.skeletonLines}>
        <Skeleton size="sm" className={styles.skeletonTitle} />
        <Skeleton size="xs" className={styles.skeletonDetail} />
      </div>
      <Skeleton size="sm" className={styles.skeletonState} />
    </div>
  ))
  const list = (
    <div aria-busy={state === 'loading' || undefined}>
      {state === 'loading' ? skeleton : null}
      {state === 'error' || state === 'forbidden' ? (
        <div className={styles.inset}>
          <StateNotice
            kind={state}
            message={t(state === 'forbidden' ? 'forbidden' : 'loadError')}
            action={state === 'error' ? { label: t('retry'), onAction: () => void load() } : null}
          />
        </div>
      ) : null}
      {state === 'ready' && visibleRows.length === 0 ? (
        <div className={styles.inset}>
          <StateNotice
            kind={query && !overview ? 'filteredEmpty' : 'empty'}
            message={t(query && !overview ? 'noMatches' : `${kind}.empty`)}
          />
        </div>
      ) : null}
      {state === 'ready' && (overview || isCustom) ? visibleRows.map(listRow) : null}
    </div>
  )
  const more =
    state === 'ready' && plugins?.page.next_cursor ? (
      <div className={overview ? styles.insetRow : undefined}>
        <StateNotice
          kind={pageError ? 'error' : 'partial'}
          message={t(pageError ? 'loadError' : 'moreAvailable')}
          action={{
            label: t(pageError ? 'retry' : 'loadMore'),
            onAction: () => {
              if (!loadingMore) void loadMore()
            },
          }}
        />
      </div>
    ) : null

  if (overview) {
    return (
      <>
        {list}
        {more}
      </>
    )
  }

  const onlyPublished = isCustom && state === 'ready' && connections.length > 0 && rows.length === 0
  const showTiles = !isCustom && state === 'ready' && visibleRows.length > 0

  return (
    <div className={styles.stackTight}>
      {isCustom ? <ConnectorCatalog scope={scope} /> : null}
      {isCustom ? (
        <SettingsGroup
        title={t(`${kind}.title`)}
        description={t(`${kind}.description`)}
        headerAction={
            <Button asChild size="sm" leadingIcon="action.create">
              <Link href={href}>{t(`${kind}.action`)}</Link>
            </Button>
          }
        wrapDescription
      />
      ) : null}
      {state === 'ready' && (rows.length > 0 || !isCustom) ? (
        <div className={styles.toolbar}>
          <SearchField
            className={styles.search}
            value={query}
            onChange={setQuery}
            aria-label={t('findConnection')}
            placeholder={t('findConnection')}
            clearLabel={t('clearSearch')}
          />
          {!isCustom ? (
            <Button asChild variant="neutral" size="sm" trailingIcon="navigation.forward">
              <Link href={href}>{t(`${kind}.action`)}</Link>
            </Button>
          ) : null}
        </div>
      ) : null}
      {onlyPublished ? null : showTiles ? (
        <div className={styles.tiles}>{visibleRows.map(tile)}</div>
      ) : (
        <Card flush>{list}</Card>
      )}
      {more}
      {!isCustom ? (
        <Card>
          <div className={styles.hintCard}>
            <span className={styles.rowIcon}>
              <SaraIcon name="entity.code" size="md" decorative />
            </span>
            <div className={styles.hintBody}>
              <p className={cn(styles.rowTextWide, styles.rowDetail)}>
                <strong>{t('business.customApiTitle')}</strong> {t('business.customApiDescription')}
              </p>
              <Button asChild variant="neutral" size="xs" trailingIcon="navigation.forward">
                <Link href="/connectors">{t('business.customApiAction')}</Link>
              </Button>
            </div>
          </div>
        </Card>
      ) : (
        <div>
          <Link href="/settings/integrations#business-apps" className={styles.link}>
            {t('custom.browseApps')}
            <SaraIcon name="navigation.forward" size="sm" decorative />
          </Link>
        </div>
      )}
    </div>
  )
}
