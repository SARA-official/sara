'use client'

import { DamDeletedMailSources } from './DamDeletedMailSources'
import { useLocale, useTranslations } from 'next-intl'
import Link from 'next/link'
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react'
import {
  isLinkableEntityType,
  type AssetDetail,
  type AssetEntityLink,
  type AssetExtractedText,
  type AssetExtractionAttempt,
  type AssetVersionDetail,
  type LinkTarget,
  type LinkableEntityType,
} from '@/lib/api/assets'
import { EntityLinkChips, EntityLinkPicker } from './EntityLinkPicker'
import { DamAssetHistory } from './DamAssetHistory'
import { getEmailWorkspaceDetail, type EmailWorkspaceDetail } from '@/lib/api/email-gate-emails'
import { buildEntityHref } from '@/components/notes/lib/note-links'
import { AtomicContextBoundary } from '@/components/knowledge/AtomicContextBoundary'
import { EntityKnowledgePanel } from '@/components/knowledge/EntityKnowledgePanel'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Button,
  Checkbox,
  CodeBlock,
  DrawerHeader,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  Field,
  Input,
  Label,
  MobileDrawer,
  SaraIcon,
  Separator,
  Skeleton,
  StateNotice,
  Textarea,
} from '@/design-system'
import { WorkAudioPresentationTemplate } from '@/features/work/WorkAudioPresentation'
import { DamLoading } from './DamLoading'
import { DamPresentationStatus } from './DamPresentationStatus'
import { useAudioPresentation, useAudioPresentationTemplateChoices } from '@/lib/audio-presentation'
import { DamAssetImage } from './DamAssetImage'
import { assetLifecycleKey } from './damAssetStatus'
import styles from './DamDetailInspector.module.css'

export type DamDetailDraft = {
  title: string
  description: string
  tagsCsv: string
  readOnly: boolean
  noAiUsage: boolean
}

export interface DamDetailInspectorProps {
  inDrawer?: boolean
  detailAsset: AssetDetail | null
  detailLoading: boolean
  queryScope: { tenantId: string; userId: string }
  shortcutIntent?: {
    assetId: string
    scopeKey: string
    kind: 'title' | 'version'
    requestId: number
    menuClosed: boolean
  } | null
  onShortcutHandled?: (requestId: number) => void
  onClose: () => void
  positionLabel: string
  canGoPrevious: boolean
  canGoNext: boolean
  onPrevious: () => void
  onNext: () => void
  detailDraft: DamDetailDraft
  setDetailDraft: Dispatch<SetStateAction<DamDetailDraft>>
  detailSaving: boolean
  onSaveDetailChanges: () => void
  /** Adds one link (contact, company, project, initiative or task); the other links stay. */
  onAddLink: (target: LinkTarget) => void
  /** Removes exactly this link. */
  onRemoveLink: (link: {
    entity_type: LinkableEntityType
    entity_id: string
    label: string
  }) => void
  /** `type:id` of the link being changed. */
  linkBusyKey: string | null
  onQuickLook: (assetId: string) => void
  onDownload: (assetId: string, version?: number) => void
  onDeleteAsset: (assetId: string, label: string) => void
  onDeleteVersion: (assetId: string, version: AssetVersionDetail, label: string) => void
  versionFile: File | null
  setVersionFile: (file: File | null) => void
  versionUploading: boolean
  onUploadNewVersion: () => void
  atomicContextEnabled: boolean
  isNarrowViewport: boolean
  knowledgeExpandedAssetId: string | null
  setKnowledgeExpandedAssetId: Dispatch<SetStateAction<string | null>>
  currentExtractedText: AssetExtractedText | null
  extractedTextBody: string
  latestExtractionAttempt: AssetExtractionAttempt | null
  formatBytes: (value: number | string | null | undefined) => string
  formatShortDate: (value: string, locale: string) => string
  formatDate: (value: string, locale: string) => string
}

const OTHER_LINK_KINDS: Record<
  string,
  'chat' | 'note' | 'emailThread' | 'event' | 'boardRecord' | 'asset'
> = {
  chat_thread: 'chat',
  note: 'note',
  email_thread: 'emailThread',
  calendar_event: 'event',
  custom_entity_record: 'boardRecord',
  asset: 'asset',
}

function LinkedRecord({
  link,
  formatShortDate,
  queryScope,
}: {
  link: AssetEntityLink
  formatShortDate: (value: string, locale: string) => string
  queryScope: { tenantId: string; userId: string }
}) {
  const t = useTranslations('dam')
  const locale = useLocale()
  const scopeKey = `${queryScope.tenantId}:${queryScope.userId}`
  const [emailState, setEmailState] = useState<{
    scopeKey: string
    detail: EmailWorkspaceDetail
  } | null>(null)

  useEffect(() => {
    if (link.entity_type !== 'email_message' || !queryScope.tenantId || !queryScope.userId) return
    let active = true
    setEmailState(null)
    void getEmailWorkspaceDetail(link.entity_id)
      .then((detail) => {
        if (active) setEmailState({ scopeKey, detail })
      })
      .catch(() => {
        if (active) setEmailState(null)
      })
    return () => {
      active = false
    }
  }, [link.entity_id, link.entity_type, queryScope.tenantId, queryScope.userId, scopeKey])

  const href =
    buildEntityHref(link.entity_type, link.entity_id) ??
    (link.entity_type === 'chat_thread'
      ? `/chat?conversation=${encodeURIComponent(link.entity_id)}`
      : link.entity_type === 'note'
        ? `/notes?note=${encodeURIComponent(link.entity_id)}`
        : null)
  const email = emailState?.scopeKey === scopeKey ? emailState.detail : null
  const rawSubject = email && typeof email.subject_raw === 'string' ? email.subject_raw.trim() : ''
  const subject = email?.subject?.trim() || rawSubject || t('desktop.linkedEmail')
  const senderName = typeof email?.from_name === 'string' ? email.from_name.trim() : ''
  const sender = senderName || email?.from_email_norm?.trim() || ''
  const mailDate = email?.received_at || email?.ingested_at
  const date = mailDate ? formatShortDate(mailDate, locale) : ''
  // A readable kind instead of one fixed "Verknüpfter Eintrag" for every reference.
  const kindKey = OTHER_LINK_KINDS[link.entity_type]
  const label =
    link.entity_type === 'email_message'
      ? subject
      : link.label || (kindKey ? t(`links.kinds.${kindKey}`) : t('desktop.linkedRecord'))
  const content = (
    <>
      <span className={styles.recordName}>{label}</span>
      {sender || date ? (
        <span className={styles.recordMeta}>{[sender, date].filter(Boolean).join(' · ')}</span>
      ) : null}
    </>
  )

  return href ? (
    <Link href={href} className={styles.record}>
      {content}
    </Link>
  ) : (
    <p className={styles.record}>{content}</p>
  )
}

export function DamDetailInspector({
  inDrawer = false,
  detailAsset,
  detailLoading,
  queryScope,
  shortcutIntent,
  onShortcutHandled,
  onClose,
  positionLabel,
  canGoPrevious,
  canGoNext,
  onPrevious,
  onNext,
  detailDraft,
  setDetailDraft,
  detailSaving,
  onSaveDetailChanges,
  onAddLink,
  onRemoveLink,
  linkBusyKey,
  onQuickLook,
  onDownload,
  onDeleteAsset,
  onDeleteVersion,
  versionFile,
  setVersionFile,
  versionUploading,
  onUploadNewVersion,
  atomicContextEnabled,
  isNarrowViewport,
  knowledgeExpandedAssetId,
  setKnowledgeExpandedAssetId,
  currentExtractedText,
  extractedTextBody,
  latestExtractionAttempt,
  formatBytes,
  formatShortDate,
  formatDate,
}: DamDetailInspectorProps) {
  const t = useTranslations('dam')
  const locale = useLocale()
  const fieldId = useId()
  const [openSections, setOpenSections] = useState<string[]>([])
  const detailsExpanded = openSections.includes('details')
  const versionsExpanded = openSections.includes('versions')
  const openSection = useCallback((section: string) => {
    setOpenSections((current) => (current.includes(section) ? current : [...current, section]))
  }, [])
  const [detailsAssetId, setDetailsAssetId] = useState(detailAsset?.id)
  /* "Präsentation erstellen" for a recording that is already a file here: the same job the work
     and chat surfaces start, with the DAM as its origin. */
  const presentationIsAudio = Boolean(detailAsset && /^audio\//i.test(detailAsset.mime))
  const presentationAllowed =
    presentationIsAudio && detailAsset?.status === 'ready' && !detailAsset?.no_ai_usage
  const presentation = useAudioPresentation(
    detailAsset?.id ?? '',
    { kind: 'dam' },
    presentationAllowed
  )
  const presentationChoices = useAudioPresentationTemplateChoices(presentationAllowed)
  const [presentationChoiceOpen, setPresentationChoiceOpen] = useState(false)
  const [presentationTemplate, setPresentationTemplate] = useState<string | null>(null)
  // State, not refs: a section mounts its fields when it opens, and the shortcut waits for them.
  const [titleInput, setTitleInput] = useState<HTMLInputElement | null>(null)
  const [versionInput, setVersionInput] = useState<HTMLInputElement | null>(null)
  const [previewMotion, setPreviewMotion] = useState({ x: 0, dragging: false })
  const previewTouch = useRef<{
    pointerId: number
    x: number
    y: number
    startTime: number
    lastX: number
    lastTime: number
    velocityX: number
    axis: 'x' | 'y' | null
  } | null>(null)
  const previewSettleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suppressPreviewClickUntil = useRef(0)

  useEffect(() => {
    setOpenSections((current) =>
      current.filter((section) => section !== 'details' && section !== 'history')
    )
    setDetailsAssetId(detailAsset?.id)
    setPresentationChoiceOpen(false)
    setPresentationTemplate(null)
    previewTouch.current = null
    if (previewSettleTimer.current) clearTimeout(previewSettleTimer.current)
    previewSettleTimer.current = null
    setPreviewMotion({ x: 0, dragging: false })
  }, [detailAsset?.id])

  useEffect(
    () => () => {
      if (previewSettleTimer.current) clearTimeout(previewSettleTimer.current)
    },
    []
  )

  useEffect(() => {
    if (
      !shortcutIntent ||
      detailLoading ||
      detailAsset?.id !== shortcutIntent.assetId ||
      detailsAssetId !== shortcutIntent.assetId ||
      shortcutIntent.scopeKey !== JSON.stringify([queryScope.tenantId, queryScope.userId])
    ) {
      return
    }

    if (shortcutIntent.kind === 'title') {
      if (!detailsExpanded) {
        openSection('details')
        return
      }
      if (!shortcutIntent.menuClosed || !titleInput) return
      titleInput.focus()
      if (document.activeElement !== titleInput) return
      titleInput.select()
    } else {
      if (!versionsExpanded) {
        openSection('versions')
        return
      }
      if (!versionInput) return
      versionInput.focus()
    }
    onShortcutHandled?.(shortcutIntent.requestId)
  }, [
    detailAsset?.id,
    detailLoading,
    detailsAssetId,
    detailsExpanded,
    onShortcutHandled,
    openSection,
    queryScope.tenantId,
    queryScope.userId,
    shortcutIntent,
    titleInput,
    versionInput,
    versionsExpanded,
  ])

  const paging = (
    <>
      <Button
        variant="ghost"
        size={inDrawer ? 'lg' : 'sm'}
        iconOnly
        icon="navigation.chevronLeft"
        aria-label={t('preview.previous')}
        disabled={detailLoading || !canGoPrevious}
        onClick={onPrevious}
      />
      <Button
        variant="ghost"
        size={inDrawer ? 'lg' : 'sm'}
        iconOnly
        icon="navigation.chevronRight"
        aria-label={t('preview.next')}
        disabled={detailLoading || !canGoNext}
        onClick={onNext}
      />
    </>
  )
  const favourite = detailLoading ? null : (
    <Button
      variant="ghost"
      size={inDrawer ? 'lg' : 'sm'}
      iconOnly
      icon="action.favourite"
      disabled
      title={t('desktop.scopeUnavailable')}
      aria-label={t('desktop.starred')}
    />
  )
  const header = inDrawer ? null : (
    <div className={styles.header}>
      <div className={styles.headerGroup}>
        {paging}
        {detailLoading ? (
          <Skeleton size="xs" className={styles.positionLoading} />
        ) : (
          <span className={styles.position}>{positionLabel}</span>
        )}
      </div>
      <div className={styles.headerGroup}>
        {favourite}
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="action.close"
          aria-label={t('details.close')}
          onClick={onClose}
        />
      </div>
    </div>
  )

  // Leave the full file name in the body, even when it needs several lines.
  const present = (body: ReactNode) => inDrawer ? (
    <MobileDrawer
      open
      title={detailAsset
        ? t('page.fileDetailsFor', { title: detailAsset.title || detailAsset.original_filename })
        : t('page.fileDetails')}
      onOpenChange={(open) => { if (!open) onClose() }}
      edgeToEdge
      expandOnKeyboard
      header={
        <DrawerHeader
          title={t('page.fileDetails')}
          actions={<>{paging}{favourite}</>}
          closeLabel={t('details.close')}
          onClose={onClose}
        />
      }
    >
      {body}
    </MobileDrawer>
  ) : body

  if (detailLoading) {
    return present(
      <div className={styles.loading}>
        {header}
        <DamLoading label={t('page.loadingDetails')} className={styles.body}>
          <Skeleton className={styles.previewLoading} />
          <Skeleton size="sm" className={styles.wideLine} />
          <Skeleton size="xs" className={styles.shortLine} />
          <div className={styles.actions} aria-hidden="true">
            <Skeleton size="md" className={styles.actionLoading} />
            <Skeleton size="md" className={styles.actionLoading} />
          </div>
          <Skeleton size="xs" className={styles.shortLine} />
          <Skeleton size="md" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </DamLoading>
      </div>
    )
  }

  if (!detailAsset) {
    return present(
      <div className={styles.emptyArea} data-sara-scroll={inDrawer ? '' : undefined}>
        <EmptyState
          state="empty"
          presentation="first-use"
          icon="entity.files"
          title={t('page.selectFile')}
          description={t('page.selectFileDescription')}
        />
      </div>
    )
  }

  const processingFailed = detailAsset.status === 'failed'

  return present(
    <>
      {header}

      <div className={styles.body} data-sara-scroll={inDrawer ? '' : undefined}>
        <div
          className={styles.preview}
          role="button"
          tabIndex={0}
          aria-label={`${t('preview.title')}: ${detailAsset.title || detailAsset.original_filename}`}
          style={
            isNarrowViewport
              ? {
                  touchAction: 'pan-y',
                  transform: `translate3d(${previewMotion.x}px, 0, 0)`,
                  transition: previewMotion.dragging
                    ? 'none'
                    : 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)',
                }
              : undefined
          }
          onPointerDown={(event) => {
            if (
              !isNarrowViewport ||
              event.pointerType !== 'touch' ||
              !event.isPrimary ||
              previewSettleTimer.current
            )
              return
            previewTouch.current = {
              pointerId: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              startTime: event.timeStamp,
              lastX: event.clientX,
              lastTime: event.timeStamp,
              velocityX: 0,
              axis: null,
            }
          }}
          onPointerMove={(event) => {
            const touch = previewTouch.current
            if (!touch || event.pointerId !== touch.pointerId) return
            const dx = event.clientX - touch.x
            const dy = event.clientY - touch.y
            if (!touch.axis && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
              touch.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y'
              if (touch.axis === 'x') event.currentTarget.setPointerCapture(event.pointerId)
            }
            if (touch.axis !== 'x') return
            const elapsed = event.timeStamp - touch.lastTime
            if (elapsed >= 8) {
              touch.velocityX = (event.clientX - touch.lastX) / elapsed
              touch.lastX = event.clientX
              touch.lastTime = event.timeStamp
            }
            const canStep = dx < 0 ? canGoNext : canGoPrevious
            const x = canStep ? dx : Math.sign(dx) * Math.min(72, Math.abs(dx) * 0.28)
            setPreviewMotion({ x, dragging: true })
          }}
          onPointerUp={(event) => {
            const touch = previewTouch.current
            previewTouch.current = null
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
            if (!touch || event.pointerId !== touch.pointerId) return
            const dx = event.clientX - touch.x
            const dy = event.clientY - touch.y
            if (
              Math.abs(dx) <= 12 &&
              Math.abs(dy) <= 12 &&
              event.timeStamp - touch.startTime < 500
            ) {
              suppressPreviewClickUntil.current = Date.now() + 350
              setPreviewMotion({ x: 0, dragging: false })
              onQuickLook(detailAsset.id)
              return
            }
            if (touch.axis !== 'x') return
            if (Math.abs(dx) > 12) suppressPreviewClickUntil.current = Date.now() + 350
            const canStep = dx < 0 ? canGoNext : canGoPrevious
            const width = event.currentTarget.clientWidth
            const velocity = event.timeStamp - touch.lastTime <= 80 ? touch.velocityX : 0
            const distance = Math.min(90, Math.max(56, width * 0.2))
            const flick =
              Math.abs(dx) >= 24 &&
              Math.abs(velocity) >= 0.45 &&
              Math.sign(velocity) === Math.sign(dx)
            if (!canStep || (Math.abs(dx) < distance && !flick)) {
              setPreviewMotion({ x: 0, dragging: false })
              return
            }
            setPreviewMotion({
              x: dx < 0 ? -width : width,
              dragging: false,
            })
            previewSettleTimer.current = setTimeout(() => {
              previewSettleTimer.current = null
              setPreviewMotion({ x: 0, dragging: false })
              if (dx < 0) onNext()
              else onPrevious()
            }, 240)
          }}
          onPointerCancel={(event) => {
            const touch = previewTouch.current
            previewTouch.current = null
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
            if (touch?.axis === 'x' && Math.abs(event.clientX - touch.x) > 12) {
              suppressPreviewClickUntil.current = Date.now() + 350
            }
            setPreviewMotion({ x: 0, dragging: false })
          }}
          onClickCapture={(event) => {
            if (event.detail > 0 && Date.now() < suppressPreviewClickUntil.current) {
              event.preventDefault()
              event.stopPropagation()
            }
          }}
          onClick={() => onQuickLook(detailAsset.id)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            onQuickLook(detailAsset.id)
          }}
        >
          {/^(image\/png|image\/jpeg|image\/webp)$/i.test(detailAsset.mime) ||
          (detailAsset.status === 'ready' &&
            /^image\//i.test(detailAsset.mime) &&
            detailAsset.thumbnail_image_url) ? (
            <DamAssetImage
              key={`${detailAsset.id}:${detailAsset.current_version}`}
              asset={detailAsset}
              thumbnail={!/^(image\/png|image\/jpeg|image\/webp)$/i.test(detailAsset.mime)}
              className={styles.inspectorImage}
              loadingFallback={
                <DamLoading label={t('preview.loading')} className={styles.imageLoading}>
                  <Skeleton className={styles.imageLoadingShape} />
                </DamLoading>
              }
            >
              <span className={styles.previewMissing}>
                <SaraIcon name="entity.files" size="xl" decorative />
                <span>{t('desktop.previewUnavailableShort')}</span>
              </span>
            </DamAssetImage>
          ) : extractedTextBody ? (
            <div className={styles.previewText}>
              <p className={styles.previewExcerpt}>
                {/* Five visible lines; the full text (often a long transcript) is under Details. */}
                {extractedTextBody.slice(0, 1200)}
              </p>
              <p className={styles.previewHint}>{t('desktop.previewExcerptHint')}</p>
            </div>
          ) : detailAsset.mime === 'application/pdf' && detailAsset.status === 'ready' ? (
            <span className={styles.previewLink}>{t('desktop.openPdfPreview')}</span>
          ) : (
            <span className={styles.previewMissing} title={t('desktop.previewUnavailable')}>
              <SaraIcon name="entity.files" size="xl" decorative />
              <span>{t('desktop.previewUnavailableShort')}</span>
            </span>
          )}
        </div>
        <section className={styles.titleBlock}>
          <h2 className={styles.title} title={detailAsset.title || detailAsset.original_filename}>
            {detailAsset.title || detailAsset.original_filename}
          </h2>
          {inDrawer ? <p className={styles.meta}>{positionLabel}</p> : null}
          <DamDeletedMailSources sources={detailAsset.deleted_mail_sources} />
          <p className={styles.meta} title={t('desktop.sourceUnavailable')}>
            {detailAsset.mime} · {formatBytes(detailAsset.size_bytes)} ·{' '}
            {t('desktop.sourceUnavailableShort')}
          </p>
        </section>
        <div className={styles.actions}>
          <Button
            size="sm"
            variant="secondary"
            leadingIcon="action.show"
            onClick={() => onQuickLook(detailAsset.id)}
          >
            {t('preview.title')}
          </Button>
          <Button
            size="sm"
            variant="neutral"
            leadingIcon="entity.aiModel"
            aria-label={t('details.aiKnowledgeTitle')}
            title={
              detailAsset.no_ai_usage || !atomicContextEnabled
                ? t('desktop.askUnavailable')
                : t('details.aiKnowledgeTitle')
            }
            disabled={detailAsset.no_ai_usage || !atomicContextEnabled}
            onClick={() => {
              openSection('details')
              setKnowledgeExpandedAssetId(detailAsset.id)
            }}
          >
            {t('details.aiKnowledgeTitle')}
          </Button>
          {presentationIsAudio ? (
            <Button
              size="sm"
              variant="neutral"
              title={
                presentationAllowed
                  ? t('desktop.presentationTitle')
                  : t('desktop.presentationUnavailable')
              }
              disabled={
                !presentationAllowed ||
                presentationChoices === null ||
                presentation.pending !== null
              }
              onClick={() => {
                // More than one template: open the choice with the workspace default preselected.
                // Exactly one (or a failed read): start at once, the workspace default applies.
                if ((presentationChoices?.templates.length ?? 0) > 1) {
                  setPresentationChoiceOpen(true)
                  return
                }
                setPresentationChoiceOpen(false)
                void presentation.start(null)
              }}
            >
              {t('desktop.presentationAction')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="action.download"
            aria-label={t('actions.downloadCurrent')}
            onClick={() => onDownload(detailAsset.id)}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon="action.more"
                aria-label={t('actions.more')}
                title={t('actions.more')}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" density="compact">
              <DropdownMenuItem
                variant="danger"
                onClick={() =>
                  onDeleteAsset(detailAsset.id, detailAsset.title || detailAsset.original_filename)
                }
              >
                {t('actions.deleteFile')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {presentationChoiceOpen && presentationAllowed ? (
          <section aria-label={t('desktop.presentationTitle')} className={styles.section}>
            <h3 className={styles.sectionTitle}>{t('desktop.presentationTitle')}</h3>
            <WorkAudioPresentationTemplate
              choices={presentationChoices}
              value={presentationTemplate}
              onChange={setPresentationTemplate}
            />
            <div>
              <Button
                size="sm"
                disabled={presentation.pending !== null}
                onClick={() => {
                  setPresentationChoiceOpen(false)
                  void presentation.start(presentationTemplate)
                }}
              >
                {t('desktop.presentationStart')}
              </Button>
            </div>
          </section>
        ) : null}
        {presentationAllowed ? (
          /* The same job as on the Work surface, drawn compact for the side panel. */
          <DamPresentationStatus presentation={presentation} />
        ) : null}
        {/* No summary or recognition pipeline feeds DAM files yet, so these rows are not drawn as
            a permanent "not yet" placeholder. A failed processing run is real news and stays. */}
        {processingFailed ? (
          <p className={styles.note} role="note">
            <SaraIcon name="status.warning" size="sm" decorative />
            <span>{t('desktop.summaryFailed')}</span>
          </p>
        ) : null}

        <section className={styles.section} aria-labelledby="dam-links-heading">
          <h3 id="dam-links-heading" className={styles.sectionTitle}>
            {t('links.title')}
          </h3>
          <EntityLinkChips
            links={detailAsset.entity_links ?? []}
            onRemove={detailAsset.read_only ? undefined : onRemoveLink}
            busyKey={linkBusyKey}
          />
          {detailAsset.read_only ? null : (
            <EntityLinkPicker
              id="dam-link-picker"
              placeholder={t('links.searchLabel')}
              disabled={linkBusyKey !== null}
              excluded={(detailAsset.entity_links ?? []).map(
                (link) => `${link.entity_type}:${link.entity_id}`
              )}
              onPick={onAddLink}
            />
          )}
          {(detailAsset.entity_links ?? []).some(
            (link) => !isLinkableEntityType(link.entity_type)
          ) ? (
            <div>
              <h4 className={styles.subTitle}>{t('links.otherLinks')}</h4>
              {(detailAsset.entity_links ?? [])
                .filter((link) => !isLinkableEntityType(link.entity_type))
                .map((link) => (
                  <LinkedRecord
                    key={`${link.entity_type}-${link.entity_id}`}
                    link={link}
                    formatShortDate={formatShortDate}
                    queryScope={queryScope}
                  />
                ))}
            </div>
          ) : null}
        </section>

        <Accordion
          type="multiple"
          variant="plain"
          className={styles.sections}
          value={openSections}
          onValueChange={setOpenSections}
        >
          <Separator />
          <AccordionItem value="details">
            <AccordionTrigger>{t('details.sectionDetails')}</AccordionTrigger>
            <AccordionContent contentClassName={styles.sectionBody}>
              {atomicContextEnabled && !detailAsset.no_ai_usage ? (
                <div
                  data-dam-knowledge=""
                  data-open={!isNarrowViewport || knowledgeExpandedAssetId === detailAsset.id}
                  className={styles.section}
                >
                  {isNarrowViewport ? (
                    <Button
                      variant="neutral"
                      align="start"
                      trailingIcon={
                        knowledgeExpandedAssetId === detailAsset.id
                          ? 'navigation.chevronUp'
                          : 'action.expand'
                      }
                      aria-expanded={knowledgeExpandedAssetId === detailAsset.id}
                      onClick={() =>
                        setKnowledgeExpandedAssetId((assetId) =>
                          assetId === detailAsset.id ? null : detailAsset.id
                        )
                      }
                    >
                      {t('details.aiKnowledgeTitle')}
                    </Button>
                  ) : null}
                  {/* This block asks Core for the file's prepared-object reference and knowledge on
                      mount. Measured on Demo 2026-10-08: that lookup took 25-44 s per opened file
                      and ten quick steps through the list exhausted Core's connection pool. Ask only
                      once the reader has opened Details for this file. */}
                  {detailsExpanded &&
                  detailsAssetId === detailAsset.id &&
                  (!isNarrowViewport || knowledgeExpandedAssetId === detailAsset.id) ? (
                    <>
                      <AtomicContextBoundary
                        enabled
                        objectType="asset"
                        objectId={detailAsset.id}
                        variant="embedded"
                        legacyFallback={
                          <EntityKnowledgePanel
                            entityType="asset"
                            entityId={detailAsset.id}
                            title={t('details.aiKnowledgeTitle')}
                            description={t('details.aiKnowledgeDescription')}
                          />
                        }
                      />
                      <Separator />
                    </>
                  ) : null}
                </div>
              ) : null}

              <section className={styles.section}>
                <SectionIntro
                  title={t('details.overview')}
                  description={t('details.overviewDescription')}
                />
                <dl className={styles.facts}>
                  <div>
                    <dt>{t('details.originalFilename')}</dt>
                    <dd>{detailAsset.original_filename}</dd>
                  </div>
                  <div>
                    <dt>{t('details.status')}</dt>
                    <dd>
                      {t(assetLifecycleKey(detailAsset.status), { status: detailAsset.status })}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('details.updated')}</dt>
                    <dd>{formatShortDate(detailAsset.updated_at, locale)}</dd>
                  </div>
                </dl>
              </section>

              <Separator />

              <section className={styles.section}>
                <SectionIntro
                  title={t('details.extractedText')}
                  description={t('details.extractedTextDescription')}
                />
                <div className={styles.badges}>
                  {currentExtractedText ? (
                    <Badge size="xs" icon={false}>
                      {currentExtractedText.text_source}
                    </Badge>
                  ) : latestExtractionAttempt ? (
                    <Badge size="xs" tone="warning">
                      {latestExtractionAttempt.status}
                    </Badge>
                  ) : null}
                  <Badge size="xs" icon={false}>
                    {currentExtractedText
                      ? t('details.characterCount', {
                          count: currentExtractedText.normalized_char_count,
                        })
                      : t('details.zeroChars')}
                  </Badge>
                  {currentExtractedText?.updated_at ? (
                    <Badge size="xs" icon={false}>
                      {t('page.updated', {
                        date: formatShortDate(currentExtractedText.updated_at, locale),
                      })}
                    </Badge>
                  ) : null}
                  {latestExtractionAttempt ? (
                    <Badge size="xs" icon={false}>
                      {latestExtractionAttempt.source} {latestExtractionAttempt.quality_state}
                    </Badge>
                  ) : null}
                </div>
                {extractedTextBody ? (
                  <CodeBlock label={t('details.extractedText')} maxHeight="md" wrap>
                    {extractedTextBody}
                  </CodeBlock>
                ) : (
                  <StateNotice kind="empty" message={t('details.noExtractedText')} />
                )}

                {detailAsset.extraction_attempts?.length ? (
                  <div className={styles.section}>
                    <h4 className={styles.subTitle}>{t('details.recentAttempts')}</h4>
                    <ul className={styles.attempts}>
                      {detailAsset.extraction_attempts.map((attempt) => (
                        <li key={attempt.id}>
                          <strong>{attempt.source}</strong>
                          <span>{attempt.status}</span>
                          <span>{attempt.quality_state}</span>
                          <span>
                            {t('details.characterCount', { count: attempt.normalized_char_count })}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </section>

              <Separator />

              <section className={styles.section}>
                <SectionIntro
                  title={t('details.metadata')}
                  description={t('details.metadataDescription')}
                />
                <Field label={t('details.title')}>
                  <Input
                    ref={setTitleInput}
                    value={detailDraft.title}
                    onChange={(event) =>
                      setDetailDraft((prev) => ({ ...prev, title: event.target.value }))
                    }
                  />
                </Field>
                <Field label={t('details.description')}>
                  <Textarea
                    rows={3}
                    value={detailDraft.description}
                    onChange={(event) =>
                      setDetailDraft((prev) => ({ ...prev, description: event.target.value }))
                    }
                  />
                </Field>
                <Field label={t('details.tags')}>
                  <Input
                    value={detailDraft.tagsCsv}
                    onChange={(event) =>
                      setDetailDraft((prev) => ({ ...prev, tagsCsv: event.target.value }))
                    }
                    placeholder={t('details.tagsPlaceholder')}
                  />
                </Field>
                <div>
                  <Button
                    size="sm"
                    leadingIcon="action.save"
                    onClick={onSaveDetailChanges}
                    loading={detailSaving}
                  >
                    {t('actions.saveMetadata')}
                  </Button>
                </div>
              </section>
            </AccordionContent>
          </AccordionItem>

          <Separator />
          <AccordionItem value="versions">
            <AccordionTrigger>{t('details.versions')}</AccordionTrigger>
            <AccordionContent contentClassName={styles.sectionBody}>
              <p className={styles.sectionText}>{t('details.versionsDescription')}</p>
              <Field
                label={t('details.uploadNewVersion')}
                // The section unmounts its fields when it closes; the picked file is kept above.
                description={versionFile?.name}
              >
                <Input
                  key={detailAsset.id}
                  ref={setVersionInput}
                  type="file"
                  onChange={(event) => setVersionFile(event.target.files?.[0] || null)}
                />
              </Field>
              <div>
                <Button
                  size="sm"
                  leadingIcon="action.upload"
                  onClick={onUploadNewVersion}
                  disabled={!versionFile}
                  loading={versionUploading}
                >
                  {t('actions.addVersion')}
                </Button>
              </div>
              <ul className={styles.versions}>
                {detailAsset.versions.map((version) => (
                  <li key={version.id}>
                    <div className={styles.versionHead}>
                      <span className={styles.versionName}>
                        {t('details.version', { number: version.version_number })} ·{' '}
                        {t(assetLifecycleKey(version.status), { status: version.status })}
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        leadingIcon="action.download"
                        onClick={() => onDownload(detailAsset.id, version.version_number)}
                      >
                        {t('actions.get')}
                      </Button>
                      <Button
                        variant="ghost"
                        tone={
                          version.version_number === detailAsset.current_version
                            ? undefined
                            : 'alert'
                        }
                        size="xs"
                        leadingIcon="action.delete"
                        disabled={version.version_number === detailAsset.current_version}
                        onClick={() =>
                          onDeleteVersion(
                            detailAsset.id,
                            version,
                            t('details.version', { number: version.version_number })
                          )
                        }
                      >
                        {t('actions.delete')}
                      </Button>
                    </div>
                    <p className={styles.sectionText}>
                      {version.filename} · {version.mime} · {formatBytes(version.size_bytes)} ·{' '}
                      {formatDate(version.created_at, locale)}
                    </p>
                  </li>
                ))}
              </ul>
            </AccordionContent>
          </AccordionItem>

          <Separator />
          <DamAssetHistory
            key={detailAsset.id}
            assetId={detailAsset.id}
            open={openSections.includes('history')}
          />

          <Separator />
          <AccordionItem value="access">
            <AccordionTrigger>{t('details.access')}</AccordionTrigger>
            <AccordionContent contentClassName={styles.sectionBody}>
              <p className={styles.sectionText}>{t('details.accessDescription')}</p>
              <div className={styles.checks}>
                <div className={styles.check}>
                  <Checkbox
                    id={`${fieldId}-read-only`}
                    checked={detailDraft.readOnly}
                    onCheckedChange={(checked) =>
                      setDetailDraft((prev) => ({ ...prev, readOnly: checked === true }))
                    }
                  />
                  <Label htmlFor={`${fieldId}-read-only`}>{t('details.readOnly')}</Label>
                </div>
                <div className={styles.check}>
                  <Checkbox
                    id={`${fieldId}-no-ai`}
                    aria-describedby={`${fieldId}-no-ai-hint`}
                    checked={detailDraft.noAiUsage}
                    onCheckedChange={(checked) =>
                      setDetailDraft((prev) => ({ ...prev, noAiUsage: checked === true }))
                    }
                  />
                  <Label htmlFor={`${fieldId}-no-ai`}>{t('details.noAiUsage')}</Label>
                </div>
              </div>
              <p id={`${fieldId}-no-ai-hint`} className={styles.sectionText}>
                {t('details.noAiUsageHint')}
              </p>
              <div>
                <Button
                  size="sm"
                  leadingIcon="action.save"
                  onClick={onSaveDetailChanges}
                  loading={detailSaving}
                >
                  {t('actions.saveMetadata')}
                </Button>
              </div>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </div>
    </>
  )
}

function SectionIntro({ title, description }: { title: string; description: string }) {
  return (
    <div>
      <h3 className={styles.sectionTitle}>{title}</h3>
      <p className={styles.sectionText}>{description}</p>
    </div>
  )
}
