'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Combobox,
  EmptyState,
  Skeleton,
} from '@/design-system'
import {
  confirmCapabilityChange,
  confirmGovernedAction,
  getAtomicUnitDetail,
  getPlatformCapabilityDetail,
  getQualityLifecycleDetail,
  isCasConflict,
  isGovernanceCatalogUnavailable,
  listPlatformCapabilities,
  listQualitySummarySelectors,
  previewCapabilityChange,
  previewGovernedAction,
  ReviewCenterAdvancedRequestError,
  searchAtomicUnits,
  type AtomicUnitDetail,
  type AtomicUnitListItem,
  type CapabilityDetail,
  type CapabilityChangePreview,
  type CapabilityListItem,
  type GovernedActionPreview,
  type QualityLifecycleDetail as QualityLifecycleDetailData,
  type QualitySummarySelector,
} from '@/lib/api/review-center-advanced'
import { AtomicUnitExplorer } from './AtomicUnitExplorer'
import { CapabilityControls } from './CapabilityControls'
import type { GovernedActionInput } from './GovernedActionDialog'
import { LimitationList } from './shared'
import { QualityLifecycleDetail } from './QualityLifecycleDetail'

export type QualityReviewSelector = Pick<QualitySummarySelector, 'reference' | 'label'> &
  Partial<Pick<QualitySummarySelector, 'sourceLabel' | 'status'>>

export function QualityReviewPanel({
  selectors: explicitSelectors,
  tenantId,
}: {
  selectors?: readonly QualityReviewSelector[]
  tenantId?: string
}) {
  const t = useTranslations('settings.reviewCenter.advanced')
  const [selectors, setSelectors] = useState<QualityReviewSelector[]>([])
  const [selectedReference, setSelectedReference] = useState('')
  const [selectorStatus, setSelectorStatus] = useState<'loading' | 'ready' | 'blocked' | 'error'>(
    explicitSelectors === undefined ? 'loading' : 'ready'
  )
  const [selectorMessage, setSelectorMessage] = useState<string | null>(null)
  const [limitations, setLimitations] = useState<string[]>([])
  const [detail, setDetail] = useState<QualityLifecycleDetailData | null>(null)
  const [detailStatus, setDetailStatus] = useState<
    'idle' | 'loading' | 'ready' | 'blocked' | 'error'
  >('idle')
  const [detailMessage, setDetailMessage] = useState<string | null>(null)

  useEffect(() => {
    if (explicitSelectors !== undefined) {
      const next = [...explicitSelectors]
      setSelectors(next)
      setLimitations([])
      setSelectorStatus('ready')
      setSelectorMessage(null)
      setSelectedReference((current) =>
        next.some((item) => item.reference === current) ? current : (next[0]?.reference ?? '')
      )
      return
    }

    const controller = new AbortController()
    setSelectorStatus('loading')
    setSelectorMessage(null)
    listQualitySummarySelectors({ tenantId, signal: controller.signal })
      .then((response) => {
        setSelectors(response.items)
        setLimitations(response.limitations)
        setSelectorStatus('ready')
        setSelectedReference((current) =>
          response.items.some((item) => item.reference === current)
            ? current
            : (response.items[0]?.reference ?? '')
        )
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setSelectors([])
        setSelectedReference('')
        if (isGovernanceCatalogUnavailable(error)) {
          setSelectorStatus('blocked')
          setSelectorMessage(t('quality.catalogRequired'))
        } else {
          setSelectorStatus('error')
          setSelectorMessage(messageFrom(error, t('quality.loadFallback')))
        }
      })
    return () => controller.abort()
  }, [explicitSelectors, tenantId])

  useEffect(() => {
    if (!selectedReference) {
      setDetail(null)
      setDetailStatus('idle')
      setDetailMessage(null)
      return
    }
    const controller = new AbortController()
    setDetail(null)
    setDetailStatus('loading')
    setDetailMessage(null)
    getQualityLifecycleDetail(selectedReference, { tenantId, signal: controller.signal })
      .then((response) => {
        setDetail(response)
        setDetailStatus('ready')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (isGovernanceCatalogUnavailable(error)) {
          setDetailStatus('blocked')
          setDetailMessage(t('quality.catalogRequired'))
        } else {
          setDetailStatus('error')
          setDetailMessage(
            error instanceof ReviewCenterAdvancedRequestError && error.status === 404
              ? t('quality.evidenceUnavailable')
              : messageFrom(error, t('quality.detailFallback'))
          )
        }
      })
    return () => controller.abort()
  }, [selectedReference, tenantId])

  const options = useMemo(
    () =>
      selectors.map((selector) => ({
        value: selector.reference,
        label: selector.label,
        description: selector.sourceLabel,
      })),
    [selectors]
  )

  return (
    <section aria-labelledby="quality-review-panel-heading" className="min-w-0">
      <div className="flex flex-col gap-3 border-b border-sara-color-border pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id="quality-review-panel-heading" className="text-lg font-semibold">
            {t('quality.panelTitle')}
          </h2>
          <p className="mt-1 text-sm text-sara-color-text-secondary">{t('quality.description')}</p>
        </div>
        {selectors.length > 0 ? (
          <div className="w-full sm:max-w-sm">
            <Combobox
              label={t('quality.selectorLabel')}
              options={options}
              value={selectedReference || null}
              onValueChange={(value) => setSelectedReference(value ?? '')}
              placeholder={t('quality.selectPlaceholder')}
              searchLabel={t('quality.searchPlaceholder')}
              searchPlaceholder={t('quality.searchPlaceholder')}
              emptyMessage={t('quality.noMatch')}
            />
          </div>
        ) : null}
      </div>

      {selectorStatus === 'loading' ? (
        <PanelStatus title={t('quality.loadingSummaries')} />
      ) : selectorStatus === 'blocked' ? (
        <PanelPrerequisiteBlocked message={selectorMessage} />
      ) : selectorStatus === 'error' ? (
        <PanelError title={t('quality.unavailable')} message={selectorMessage} />
      ) : selectors.length === 0 ? (
        <PanelEmpty title={t('quality.noneSelected')} message={t('quality.noneAvailable')} />
      ) : detailStatus === 'loading' ? (
        <PanelStatus title={t('quality.loadingDetail')} />
      ) : detailStatus === 'blocked' ? (
        <PanelPrerequisiteBlocked message={detailMessage} />
      ) : detailStatus === 'error' ? (
        <PanelError title={t('quality.detailUnavailable')} message={detailMessage} />
      ) : detail ? (
        <div className="py-5">
          <QualityLifecycleDetail detail={detail} />
        </div>
      ) : (
        <PanelEmpty title={t('quality.selectTitle')} message={t('quality.selectDescription')} />
      )}
      <PanelLimitations items={limitations} />
    </section>
  )
}

export function AtomicUnitReviewPanel({ tenantId }: { tenantId?: string }) {
  const t = useTranslations('settings.reviewCenter.advanced')
  const [searchValue, setSearchValue] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [items, setItems] = useState<AtomicUnitListItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [limitations, setLimitations] = useState<string[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [selectedReference, setSelectedReference] = useState('')
  const [detail, setDetail] = useState<AtomicUnitDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailMessage, setDetailMessage] = useState<string | null>(null)
  const [detailRevision, setDetailRevision] = useState(0)

  useEffect(() => {
    const timeout = window.setTimeout(() => setDebouncedQuery(searchValue.trim()), 300)
    return () => window.clearTimeout(timeout)
  }, [searchValue])

  useEffect(() => {
    const controller = new AbortController()
    setListLoading(true)
    setListError(null)
    searchAtomicUnits({ query: debouncedQuery, limit: 25 }, { tenantId, signal: controller.signal })
      .then((response) => {
        setItems(response.items)
        setNextCursor(response.page.nextCursor)
        setLimitations(response.limitations)
        setListLoading(false)
        setSelectedReference((current) =>
          response.items.some((item) => item.reference === current) ? current : ''
        )
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setItems([])
        setNextCursor(null)
        setListLoading(false)
        setListError(messageFrom(error, t('atomic.loadFallback')))
      })
    return () => controller.abort()
  }, [debouncedQuery, tenantId])

  useEffect(() => {
    if (!selectedReference) {
      setDetail(null)
      setDetailLoading(false)
      setDetailMessage(null)
      return
    }
    const controller = new AbortController()
    setDetail(null)
    setDetailLoading(true)
    setDetailMessage(null)
    getAtomicUnitDetail(selectedReference, { tenantId, signal: controller.signal })
      .then((response) => {
        setDetail(response)
        setDetailLoading(false)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setDetailLoading(false)
        setDetailMessage(messageFrom(error, t('atomic.detailFallback')))
      })
    return () => controller.abort()
  }, [detailRevision, selectedReference, tenantId])

  const loadMore = async () => {
    if (!nextCursor || listLoading) return
    setListLoading(true)
    setListError(null)
    try {
      const response = await searchAtomicUnits(
        { query: debouncedQuery, cursor: nextCursor, limit: 25 },
        { tenantId }
      )
      setItems((current) => [...current, ...response.items])
      setNextCursor(response.page.nextCursor)
      setLimitations(response.limitations)
    } catch (error) {
      setListError(messageFrom(error, t('atomic.moreFallback')))
    } finally {
      setListLoading(false)
    }
  }

  return (
    <section aria-labelledby="atomic-review-panel-heading" className="min-w-0">
      <div className="mb-4">
        <h2 id="atomic-review-panel-heading" className="text-lg font-semibold">
          {t('atomic.title')}
        </h2>
        <p className="mt-1 text-sm text-sara-color-text-secondary">{t('atomic.description')}</p>
      </div>
      {listError ? <PanelError title={t('atomic.unavailable')} message={listError} /> : null}
      <AtomicUnitExplorer
        items={items}
        selected={detail}
        searchValue={searchValue}
        onSearchChange={setSearchValue}
        onSelect={setSelectedReference}
        loading={listLoading}
        detailLoading={detailLoading}
        detailMessage={detailMessage}
        limitations={limitations}
        nextCursor={nextCursor}
        onLoadMore={loadMore}
        onPreviewAction={(action, targetReference, input: GovernedActionInput) =>
          previewGovernedAction({ action, targetReference, ...input }, { tenantId })
        }
        onConfirmAction={(preview: GovernedActionPreview) =>
          confirmGovernedAction(preview.token, { tenantId })
        }
        onConfirmed={() => setDetailRevision((current) => current + 1)}
      />
    </section>
  )
}

export function PlatformCapabilityReviewPanel({ tenantId }: { tenantId: string }) {
  const t = useTranslations('settings.reviewCenter.advanced')
  const [items, setItems] = useState<CapabilityListItem[]>([])
  const [selectedReference, setSelectedReference] = useState('')
  const [detail, setDetail] = useState<CapabilityDetail | null>(null)
  const [limitations, setLimitations] = useState<string[]>([])
  const [listStatus, setListStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [detailStatus, setDetailStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [message, setMessage] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [refreshRevision, setRefreshRevision] = useState(0)

  useEffect(() => {
    if (!tenantId.trim()) {
      setItems([])
      setLimitations([])
      setSelectedReference('')
      setListStatus('idle')
      return
    }
    const controller = new AbortController()
    setListStatus('loading')
    setMessage(null)
    listPlatformCapabilities(tenantId, controller.signal)
      .then((response) => {
        setItems(response.items)
        setLimitations(response.limitations ?? [])
        setListStatus('ready')
        setSelectedReference((current) =>
          response.items.some((item) => item.reference === current)
            ? current
            : (response.items[0]?.reference ?? '')
        )
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setItems([])
        setLimitations([])
        setSelectedReference('')
        setListStatus('error')
        setMessage(messageFrom(error, t('capability.listFallback')))
      })
    return () => controller.abort()
  }, [refreshRevision, tenantId])

  useEffect(() => {
    if (!selectedReference || !tenantId.trim()) {
      setDetail(null)
      setDetailStatus('idle')
      return
    }
    const controller = new AbortController()
    setDetail(null)
    setDetailStatus('loading')
    setMessage(null)
    getPlatformCapabilityDetail(selectedReference, tenantId, controller.signal)
      .then((response) => {
        setDetail(response)
        setDetailStatus('ready')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setDetailStatus('error')
        setMessage(messageFrom(error, t('capability.detailFallback')))
      })
    return () => controller.abort()
  }, [refreshRevision, selectedReference, tenantId])

  if (!tenantId.trim()) {
    return (
      <PanelEmpty
        title={t('capability.selectWorkspace')}
        message={t('capability.selectWorkspaceDescription')}
      />
    )
  }

  const confirmChange = async (preview: CapabilityChangePreview, reason: string) => {
    try {
      await confirmCapabilityChange(preview.token, preview.revision, reason, tenantId)
      setSuccess(t('capability.changeConfirmed'))
      setRefreshRevision((current) => current + 1)
    } catch (error) {
      if (isCasConflict(error)) {
        setSuccess(null)
        setRefreshRevision((current) => current + 1)
        throw new Error(t('capability.stalePreview'))
      }
      throw error
    }
  }

  return (
    <section aria-labelledby="platform-capability-panel-heading" className="min-w-0">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 id="platform-capability-panel-heading" className="text-lg font-semibold">
            {t('capability.title')}
          </h2>
          <p className="mt-1 text-sm text-sara-color-text-secondary">{t('capability.description')}</p>
        </div>
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          onClick={() => setRefreshRevision((current) => current + 1)}
          loading={listStatus === 'loading'}
        >
          {t('actions.refresh')}
        </Button>
      </div>
      {success ? (
        <Alert
          className="mb-4"
          density="compact"
          tone="success"
          icon="status.success"
          role="alert"
          description={success}
        />
      ) : null}
      {listStatus === 'loading' && items.length === 0 ? (
        <PanelStatus title={t('capability.loadingVersions')} />
      ) : listStatus === 'error' ? (
        <PanelError title={t('capability.unavailable')} message={message} />
      ) : listStatus === 'ready' && items.length === 0 ? (
        <PanelEmpty title={t('capability.none')} message={t('capability.noneAvailable')} />
      ) : (
        <>
          {detailStatus === 'loading' ? (
            <PanelStatus title={t('capability.loadingDetail')} />
          ) : detailStatus === 'error' ? (
            <PanelError title={t('capability.detailUnavailable')} message={message} />
          ) : null}
          <CapabilityControls
            items={items}
            selected={detail}
            onSelect={(reference) => {
              setSuccess(null)
              setSelectedReference(reference)
            }}
            onPreviewChange={(input) => previewCapabilityChange(selectedReference, input, tenantId)}
            onConfirmChange={confirmChange}
          />
          <PanelLimitations items={limitations} />
        </>
      )}
    </section>
  )
}

function PanelStatus({ title }: { title: string }) {
  const t = useTranslations('settings.reviewCenter.advanced')
  const spoken = t('states.loading', { title })
  return (
    <div className="grid gap-sara-3 py-5" role="status" aria-busy="true">
      <span className="sr-only">{spoken}</span>
      <Skeleton size="md" className="max-w-sm" />
      <Skeleton size="sm" />
      <Skeleton size="lg" />
    </div>
  )
}

function PanelEmpty({ title, message }: { title: string; message: string }) {
  return <EmptyState className="my-4" density="compact" state="empty" title={title} description={message} />
}

function PanelError({ title, message }: { title: string; message: string | null }) {
  const t = useTranslations('settings.reviewCenter.advanced')
  return (
    <Alert className="my-4" tone="danger" icon="status.error">
      <AlertTitle>
        <h3>{title}</h3>
      </AlertTitle>
      <AlertDescription>{message ?? t('states.requestUnavailable')}</AlertDescription>
    </Alert>
  )
}

function PanelPrerequisiteBlocked({ message }: { message: string | null }) {
  const t = useTranslations('settings.reviewCenter.advanced')
  return (
    <Alert className="my-4" tone="warning" icon="status.warning">
      <AlertTitle>
        <h3>{t('quality.governanceUnavailable')}</h3>
      </AlertTitle>
      <AlertDescription>{message ?? t('quality.catalogRequiredShort')}</AlertDescription>
    </Alert>
  )
}

function PanelLimitations({ items }: { items: string[] }) {
  const t = useTranslations('settings.reviewCenter.advanced')
  return (
    <LimitationList className="my-4" title={t('labels.limitations')} items={items} heading="h3" />
  )
}

function messageFrom(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback
}
