'use client'

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { useTranslations } from 'next-intl'
import { Badge, Button, Checkbox, Input, Label, OptionSelect, cn } from '@/design-system'
import { assetsAPI } from '@/lib/api/assets'
import { formatFileSize } from '@/lib/file-size'
import {
  PRESENTATION_MASTER_LIMITS,
  PRESENTATION_MASTER_ZONE_ROLES,
  PRESENTATION_TEMPLATE_LAYOUTS,
  masterTemplateProblem,
  presentationTemplatesApi,
  PresentationTemplateApiError,
  type PresentationMaster,
  type PresentationMasterPage,
  type PresentationMasterZone,
  type PresentationMasterZoneRole,
  type PresentationTemplateLayout,
} from '@/lib/api/presentation-templates'
import local from './audioPresentation.module.css'
import overlay from './presentationMasterOverlay.module.css'
import styles from './processes.module.css'

type Translate = ReturnType<typeof useTranslations>

const limits = PRESENTATION_MASTER_LIMITS

/**
 * The one honest sentence about what a master template produces in PowerPoint. It is a fact about
 * the output, not a warning: the background is a picture of the page, the text SARA writes stays
 * editable text on top of it.
 */
export function MasterPptxOutputNote({ t }: { t: Translate }) {
  return <span className={cn(local.hint, local.hintBlock)}>{t('audioPresentation.templates.master.pptxOutputNote')}</span>
}

/**
 * The plain sentence of `masterTemplateProblem`: why this template cannot be the process default
 * and cannot start a deck. Renders nothing for a usable template, so the caller may put it wherever
 * the reason belongs (the master editor, beside the default-template select).
 */
export function MasterProblemNotice({
  kind,
  master,
  t,
}: {
  kind: 'data' | 'master'
  master: PresentationMaster | null | undefined
  t: Translate
}) {
  const problem = masterTemplateProblem({ kind, master })
  if (!problem) return null
  return (
    <span
      className={cn(local.hint, local.hintBlock, styles.error)}
      role="alert"
      data-master-problem={problem}
    >
      {t(`audioPresentation.templates.master.problem.${problem}`)}
    </span>
  )
}

/** One page's rasterised background, read through the ordinary authorized file download. */
function PageImage({ assetId, alt }: { assetId: string; alt: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    let created: string | null = null
    setUrl(null)
    assetsAPI
      .fetchAssetFile(assetId)
      .then((file) => {
        if (!active) return
        created = URL.createObjectURL(file.blob)
        setUrl(created)
      })
      .catch(() => undefined)
    return () => {
      active = false
      if (created) URL.revokeObjectURL(created)
    }
  }, [assetId])
  if (!url) return <span className={local.hint}>{alt}</span>
  // eslint-disable-next-line @next/next/no-img-element -- a blob URL of an authorized download
  return <img className={overlay.pageImage} src={url} alt={alt} data-page-image={assetId} />
}

/** A zone's inches as the number the input shows; an unparseable field stays empty, never `0`. */
function inText(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : ''
}

function parseIn(raw: string): number {
  return raw.trim() === '' ? Number.NaN : Number(raw)
}

/** True when a zone may be sent: an id, and four numbers inside Core's own bounds. */
export function zoneUsable(zone: PresentationMasterZone): boolean {
  const { min, max, minSize } = limits.zoneIn
  const id = zone.id.trim()
  if (id.length < 1 || id.length > limits.zoneIdMaxChars) return false
  if (![zone.x_in, zone.y_in].every((value) => Number.isFinite(value) && value >= min && value <= max))
    return false
  return [zone.w_in, zone.h_in].every(
    (value) => Number.isFinite(value) && value >= minSize && value <= max
  )
}

/**
 * The refusal of a save, in the same shape the editor's other refusals have: no page serves
 * `bullets`, or a zone is unusable. An unusable zone blocks the save rather than being dropped —
 * dropping it would render a template the person never saw.
 */
export type MasterProblem = 'noBullets' | 'titleBody' | 'zones'
export function masterProblems(master: PresentationMaster | null | undefined): MasterProblem[] {
  if (!master) return []
  const problems: MasterProblem[] = []
  const masterProblem = masterTemplateProblem({ kind: 'master', master })
  if (masterProblem === 'MASTER_NO_BULLETS_PAGE') problems.push('noBullets')
  if (masterProblem === 'MASTER_TITLE_NO_BODY_ZONE') problems.push('titleBody')
  if (master.pages.some((page) => page.zones.some((zone) => !zoneUsable(zone)))) {
    problems.push('zones')
  }
  return problems
}

let zoneSeq = 0
function newZone(existing: PresentationMasterZone[]): PresentationMasterZone {
  let id = `zone-${existing.length + 1}`
  while (existing.some((zone) => zone.id === id)) {
    zoneSeq += 1
    id = `zone-${existing.length + 1}-${zoneSeq}`
  }
  return { id, role: 'body', fit_role: 'body', x_in: 0.5, y_in: 0.5, w_in: 2, h_in: 1 }
}

interface MasterEditorProps {
  master: PresentationMaster | null
  kind: 'data' | 'master'
  canEdit: boolean
  disabled: boolean
  t: Translate
  locale: string
  onChange: (master: PresentationMaster | null) => void
  /** Reuses the editor's own notice line for what is not a field problem (upload, intake). */
  onNotice: (notice: { tone: 'quiet' | 'error'; text: string } | null) => void
}

/**
 * "Vorlage aus Datei": pick the template PDF (required) and the matching PPTX (optional), read the
 * pages back, then say which layouts each page serves and where the text goes. Everything here edits
 * the ONE `master` block the template record carries; saving is the editor's own save.
 */
export function PresentationMasterEditor({
  master,
  kind,
  canEdit,
  disabled,
  t,
  locale,
  onChange,
  onNotice,
}: MasterEditorProps) {
  const pdfRef = useRef<HTMLInputElement | null>(null)
  const pptxRef = useRef<HTMLInputElement | null>(null)
  const [busy, setBusy] = useState(false)
  /** The two files chosen but not yet read; reading them is one step, so both go together. */
  const [picked, setPicked] = useState<{ pdf: File | null; pptx: File | null }>({
    pdf: null,
    pptx: null,
  })

  const setPages = useCallback(
    (pages: PresentationMasterPage[]) => {
      if (!master) return
      onChange({ ...master, pages })
    },
    [master, onChange]
  )

  const setPage = (pageIndex: number, change: Partial<PresentationMasterPage>) => {
    if (!master) return
    setPages(
      master.pages.map((page) => (page.page_index === pageIndex ? { ...page, ...change } : page))
    )
  }

  const setZone = (
    pageIndex: number,
    zoneId: string,
    change: Partial<PresentationMasterZone>
  ) => {
    if (!master) return
    setPages(
      master.pages.map((page) =>
        page.page_index !== pageIndex
          ? page
          : {
              ...page,
              // Publish the edit and invalidate its approval together; a second update built
              // from `master` would restore the old zones over the just-edited ones.
              confirmed: false,
              zones: page.zones.map((zone) =>
                zone.id === zoneId ? { ...zone, ...change } : zone
              ),
            }
      )
    )
  }

  /** Upload both files through the DAM route the logo upload already uses, then read the pages. */
  const read = async () => {
    const { pdf, pptx } = picked
    if (!pdf) return
    setBusy(true)
    onNotice(null)
    try {
      const pdfAsset = await assetsAPI.uploadDirect(pdf, { title: pdf.name, usage: 'dam' })
      const pptxAsset = pptx
        ? await assetsAPI.uploadDirect(pptx, { title: pptx.name, usage: 'dam' })
        : null
      const { master: read_ } = await presentationTemplatesApi.masterIntake({
        pdf_asset_id: pdfAsset.id,
        pptx_asset_id: pptxAsset?.id ?? null,
      })
      onChange(read_)
      onNotice({ tone: 'quiet', text: t('audioPresentation.templates.master.intakeDone') })
    } catch (error) {
      onNotice({
        tone: 'error',
        text:
          error instanceof PresentationTemplateApiError
            ? error.message
            : t('audioPresentation.templates.master.intakeFailed'),
      })
    } finally {
      setBusy(false)
      setPicked({ pdf: null, pptx: null })
      if (pdfRef.current) pdfRef.current.value = ''
      if (pptxRef.current) pptxRef.current.value = ''
    }
  }

  const choose = (which: 'pdf' | 'pptx', file: File | undefined) => {
    if (!file) return
    const wantMime = which === 'pdf' ? limits.pdfMime : limits.pptxMime
    if (file.type !== wantMime) {
      onNotice({
        tone: 'error',
        text: t(`audioPresentation.templates.master.wrongType.${which}`),
      })
      return
    }
    if (which === 'pdf' && file.size > limits.pdfMaxBytes) {
      onNotice({
        tone: 'error',
        text: t('audioPresentation.templates.master.tooLarge', {
          size: formatFileSize(locale, file.size) ?? '?',
          max: formatFileSize(locale, limits.pdfMaxBytes) ?? '?',
        }),
      })
      return
    }
    onNotice(null)
    setPicked((current) => ({ ...current, [which]: file }))
  }

  return (
    <div data-template-master={kind}>
      {canEdit ? (
        <div className={local.inline}>
          <input
            ref={pdfRef}
            id="master-pdf-file"
            type="file"
            className={local.srOnlyFile}
            accept={limits.pdfMime}
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              choose('pdf', event.target.files?.[0])
            }}
          />
          <input
            ref={pptxRef}
            id="master-pptx-file"
            type="file"
            className={local.srOnlyFile}
            accept={limits.pptxMime}
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              choose('pptx', event.target.files?.[0])
            }}
          />
          <Button
            size="xs"
            variant="neutral"
            disabled={disabled || busy}
            onClick={() => pdfRef.current?.click()}
          >
            {t('audioPresentation.templates.master.pickPdf')}
          </Button>
          <Button
            size="xs"
            variant="neutral"
            disabled={disabled || busy}
            onClick={() => pptxRef.current?.click()}
          >
            {t('audioPresentation.templates.master.pickPptx')}
          </Button>
          <Button
            size="xs"
            loading={busy}
            disabled={disabled || busy || !picked.pdf}
            onClick={() => void read()}
          >
            {t('audioPresentation.templates.master.read')}
          </Button>
          {picked.pdf ? (
            <span>{t('audioPresentation.templates.master.pickedPdf', { name: picked.pdf.name })}</span>
          ) : null}
          {picked.pptx ? (
            <span>{t('audioPresentation.templates.master.pickedPptx', { name: picked.pptx.name })}</span>
          ) : null}
        </div>
      ) : null}
      <span className={cn(local.hint, local.hintBlock)}>
        {t('audioPresentation.templates.master.limitsHint', {
          max: formatFileSize(locale, limits.pdfMaxBytes) ?? '?',
          pages: limits.pdfMaxPages,
          dpi: limits.rasterDpi,
        })}
      </span>
      <MasterPptxOutputNote t={t} />
      <MasterProblemNotice kind={kind} master={master} t={t} />

      {!master ? (
        <span className={cn(local.hint, local.hintBlock)}>
          {t('audioPresentation.templates.master.noneYet')}
        </span>
      ) : (
        <div className={overlay.pageList}>
          {master.pages.map((page) => (
            <MasterPageRow
              key={page.page_index}
              page={page}
              slide={master.slide_size}
              disabled={disabled}
              canEdit={canEdit}
              t={t}
              onRole={(layout, on) => {
                const roles = on
                  ? [...page.roles, layout]
                  : page.roles.filter((role) => role !== layout)
                setPage(page.page_index, { roles, confirmed: false })
              }}
              onZone={(zoneId, change) => setZone(page.page_index, zoneId, change)}
              onAddZone={() =>
                setPage(page.page_index, {
                  zones: [...page.zones, newZone(page.zones)],
                  confirmed: false,
                })
              }
              onDropZone={(zoneId) =>
                setPage(page.page_index, {
                  zones: page.zones.filter((zone) => zone.id !== zoneId),
                  confirmed: false,
                })
              }
              onConfirm={() => setPage(page.page_index, { confirmed: true })}
            />
          ))}
        </div>
      )}
    </div>
  )
}

interface PageRowProps {
  page: PresentationMasterPage
  slide: { w_in: number; h_in: number }
  canEdit: boolean
  disabled: boolean
  t: Translate
  onRole: (layout: PresentationTemplateLayout, on: boolean) => void
  onZone: (zoneId: string, change: Partial<PresentationMasterZone>) => void
  onAddZone: () => void
  onDropZone: (zoneId: string) => void
  onConfirm: () => void
}

function MasterPageRow({
  page,
  slide,
  canEdit,
  disabled,
  t,
  onRole,
  onZone,
  onAddZone,
  onDropZone,
  onConfirm,
}: PageRowProps) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  /** What is being dragged, and where the pointer started relative to the zone's corner. */
  const dragRef = useRef<{ id: string; mode: 'move' | 'resize'; x: number; y: number; zone: PresentationMasterZone } | null>(null)

  const inchesPerPixel = useCallback(() => {
    const width = stageRef.current?.getBoundingClientRect().width ?? 0
    return width > 0 ? slide.w_in / width : 0
  }, [slide.w_in])

  const onPointerMove = (event: ReactPointerEvent) => {
    const drag = dragRef.current
    if (!drag || disabled) return
    const perPixel = inchesPerPixel()
    if (perPixel <= 0) return
    const dx = (event.clientX - drag.x) * perPixel
    const dy = (event.clientY - drag.y) * perPixel
    const { min, max, minSize } = limits.zoneIn
    const clamp = (value: number, low: number, high: number) =>
      Math.min(high, Math.max(low, Math.round(value * 100) / 100))
    if (drag.mode === 'move') {
      const w = drag.zone.w_in
      const h = drag.zone.h_in
      onZone(drag.id, {
        x_in: clamp(drag.zone.x_in + dx, min, Math.max(min, max - w)),
        y_in: clamp(drag.zone.y_in + dy, min, Math.max(min, slide.h_in - h)),
      })
    } else {
      onZone(drag.id, {
        w_in: clamp(drag.zone.w_in + dx, minSize, max),
        h_in: clamp(drag.zone.h_in + dy, minSize, slide.h_in),
      })
    }
  }

  const startDrag = (
    event: ReactPointerEvent,
    zone: PresentationMasterZone,
    mode: 'move' | 'resize'
  ) => {
    if (disabled || zone.role === 'protected') return
    event.preventDefault()
    dragRef.current = { id: zone.id, mode, x: event.clientX, y: event.clientY, zone }
  }

  const boxStyle = (zone: PresentationMasterZone): CSSProperties => ({
    left: `${(zone.x_in / slide.w_in) * 100}%`,
    top: `${(zone.y_in / slide.h_in) * 100}%`,
    width: `${(zone.w_in / slide.w_in) * 100}%`,
    height: `${(zone.h_in / slide.h_in) * 100}%`,
  })

  const field = (
    zone: PresentationMasterZone,
    key: 'x_in' | 'y_in' | 'w_in' | 'h_in',
    label: string
  ): ReactNode => {
    const id = `master-zone-${page.page_index}-${zone.id}-${key}`
    const value = zone[key]
    const bad = !zoneUsable(zone)
    return (
      <span key={key} className={overlay.zoneRow}>
        <span className={overlay.zoneIn}>
          <Input
            id={id}
            type="number"
            size="xs"
            value={inText(value)}
            min={key === 'w_in' || key === 'h_in' ? limits.zoneIn.minSize : limits.zoneIn.min}
            max={limits.zoneIn.max}
            step={limits.zoneIn.step}
            disabled={disabled || zone.role === 'protected'}
            invalid={bad}
            aria-label={label}
            onChange={(event) => onZone(zone.id, { [key]: parseIn(event.target.value) })}
          />
        </span>
        <label htmlFor={id}>{label}</label>
      </span>
    )
  }

  return (
    <div className={overlay.page} data-master-page={page.page_index}>
      <div className={overlay.pageHead}>
        <span>{t('audioPresentation.templates.master.page', { number: page.page_index + 1 })}</span>
        {page.confirmed ? null : (
          <Badge size="xs" tone="warning" data-master-unconfirmed={page.page_index}>
            {t('audioPresentation.templates.master.unconfirmedBadge')}
          </Badge>
        )}
        <span className={overlay.roles}>
          {PRESENTATION_TEMPLATE_LAYOUTS.map((layout) => {
            const id = `master-roles-${page.page_index}-${layout}`
            return (
              <span key={layout} className={overlay.role}>
                <Checkbox
                  flush
                  size="sm"
                  id={id}
                  checked={page.roles.includes(layout)}
                  disabled={disabled}
                  onCheckedChange={(checked) => onRole(layout, checked === true)}
                />
                <Label htmlFor={id}>{t(`audioPresentation.templates.layout.${layout}`)}</Label>
              </span>
            )
          })}
        </span>
        {canEdit ? (
          <Button
            size="xs"
            variant="neutral"
            disabled={disabled || page.confirmed}
            onClick={onConfirm}
          >
            {t('audioPresentation.templates.master.confirmPage')}
          </Button>
        ) : null}
      </div>

      <div
        ref={stageRef}
        className={overlay.stage}
        style={{ aspectRatio: `${slide.w_in} / ${slide.h_in}` }}
        onPointerMove={onPointerMove}
        onPointerUp={() => {
          dragRef.current = null
        }}
        onPointerLeave={() => {
          dragRef.current = null
        }}
      >
        <PageImage
          assetId={page.page_asset_id}
          alt={t('audioPresentation.templates.master.pageAlt', { number: page.page_index + 1 })}
        />
        {page.zones.map((zone) => (
          <div
            key={zone.id}
            className={cn(overlay.box, zone.role === 'protected' && overlay.boxProtected)}
            style={boxStyle(zone)}
            data-master-zone={zone.id}
            data-master-zone-role={zone.role}
            tabIndex={0}
            role="group"
            aria-label={t('audioPresentation.templates.master.zoneAria', { id: zone.id })}
            onPointerDown={(event) => startDrag(event, zone, 'move')}
          >
            <span className={overlay.boxLabel}>
              {t(`audioPresentation.templates.master.zoneRole.${zone.role}`)}
            </span>
            {zone.role === 'protected' || disabled ? null : (
              <span
                className={overlay.handle}
                onPointerDown={(event) => startDrag(event, zone, 'resize')}
              />
            )}
          </div>
        ))}
      </div>

      <div className={overlay.zonePanel}>
        {page.zones.map((zone) => {
          const roleId = `master-zone-role-${page.page_index}-${zone.id}`
          return (
            <div key={zone.id} className={overlay.zoneRow} data-master-zone-row={zone.id}>
              <span className={overlay.zoneRole}>
                <OptionSelect
                  id={roleId}
                  size="xs"
                  value={zone.role}
                  disabled={disabled}
                  onValueChange={(value) => {
                    const role = value as PresentationMasterZoneRole
                    onZone(zone.id, {
                      role,
                      // A protected zone carries no text, so it has no fit role either.
                      fit_role: role === 'protected' ? null : (zone.fit_role ?? 'body'),
                    })
                  }}
                  options={PRESENTATION_MASTER_ZONE_ROLES.map((role) => ({
                    value: role,
                    label: t(`audioPresentation.templates.master.zoneRole.${role}`),
                  }))}
                />
              </span>
              <label htmlFor={roleId}>{zone.id}</label>
              {(['x_in', 'y_in', 'w_in', 'h_in'] as const).map((key) =>
                field(zone, key, t(`audioPresentation.templates.master.zoneField.${key}`))
              )}
              {canEdit ? (
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={disabled}
                  onClick={() => onDropZone(zone.id)}
                >
                  {t('audioPresentation.templates.master.zoneDelete')}
                </Button>
              ) : null}
            </div>
          )
        })}
        {canEdit ? (
          <Button
            size="xs"
            variant="neutral"
            disabled={disabled}
            onClick={onAddZone}
          >
            {t('audioPresentation.templates.master.zoneAdd')}
          </Button>
        ) : null}
        <span className={cn(local.hint, local.hintBlock)}>
          {t('audioPresentation.templates.master.zoneHint')}
        </span>
      </div>
    </div>
  )
}
