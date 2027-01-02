'use client'

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Badge,
  Button,
  Input,
  OptionSelect,
  Skeleton,
  Textarea,
  ToastAction,
  cn,
  toast,
} from '@/design-system'
import { assetsAPI } from '@/lib/api/assets'
import { formatFileSize } from '@/lib/file-size'
import {
  PRESENTATION_TEMPLATE_FIT_ALIGNS,
  PRESENTATION_TEMPLATE_FIT_MODES,
  PRESENTATION_TEMPLATE_FIT_ROLES,
  PRESENTATION_TEMPLATE_LAYOUTS,
  PRESENTATION_TEMPLATE_LAYOUT_USES,
  PRESENTATION_TEMPLATE_LIMITS,
  PRESENTATION_TEMPLATE_SLIDE_SIZES,
  PresentationTemplateApiError,
  getRenderHostFonts,
  isPresentationTemplateVersionConflict,
  presentationTemplatesApi,
  type PresentationTemplate,
  type PresentationTemplateDetail,
  type PresentationTemplateFit,
  type PresentationTemplateFitMode,
  type PresentationTemplateFitRole,
  type PresentationTemplateFitRoleRange,
  type PresentationTemplateFitVerticalAlign,
  type PresentationTemplateLayout,
  type PresentationTemplateLayoutUse,
  type PresentationTemplatePatch,
  type PresentationTemplateRecord,
  type PresentationTemplateSlideSize,
  type RenderHostFonts,
} from '@/lib/api/presentation-templates'
import local from './audioPresentation.module.css'
import {
  MasterProblemNotice,
  PresentationMasterEditor,
  masterProblems,
} from './PresentationMasterEditor'
import styles from './processes.module.css'
import { PresentationNativeEditor } from './PresentationNativeEditor'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type Translate = ReturnType<typeof useTranslations>

const UNDO_WINDOW_MS = 10_000
const HEX = /^#[0-9A-Fa-f]{6}$/
const FONT = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/

/**
 * What "Textanpassung" starts from the first time a template is switched to "An den Platz
 * anpassen": readable on a 16:9 slide, and wide enough that SARA has room to move.
 */
export const FIT_DEFAULTS: PresentationTemplateFit = {
  mode: 'fit',
  vertical_align: 'top',
  roles: {
    title: { min_font_pt: 24, max_font_pt: 40, min_line_spacing: 1, max_line_spacing: 1.6 },
    body: { min_font_pt: 14, max_font_pt: 24, min_line_spacing: 1, max_line_spacing: 1.6 },
    table_cell: { min_font_pt: 10, max_font_pt: 18, min_line_spacing: 1, max_line_spacing: 1.6 },
    metric_value: { min_font_pt: 24, max_font_pt: 44, min_line_spacing: 1, max_line_spacing: 1.6 },
    metric_label: { min_font_pt: 10, max_font_pt: 16, min_line_spacing: 1, max_line_spacing: 1.6 },
  },
}

/**
 * What an input offers and what may be sent: font size in pt, line spacing as a factor. These are
 * the backend's own bounds (`fitRoleSchema` in Core's `presentationTemplate.ts`: 6–72 pt, 1–3
 * spacing), so every value the editor accepts is a value the save accepts.
 */
const FIT_BOUNDS = {
  pt: { min: 6, max: 72, step: 1 },
  factor: { min: 1, max: 3, step: 0.05 },
} as const

/** The four numbers of a role, in the order they are read, each with the unit it is measured in. */
const FIT_FIELDS: ReadonlyArray<{
  field: keyof PresentationTemplateFitRoleRange
  unit: keyof typeof FIT_BOUNDS
}> = [
  { field: 'min_font_pt', unit: 'pt' },
  { field: 'max_font_pt', unit: 'pt' },
  { field: 'min_line_spacing', unit: 'factor' },
  { field: 'max_line_spacing', unit: 'factor' },
]

/**
 * The stored block as an editable copy. `null` (no block) is today's fixed behaviour; a role the
 * record does not carry falls back to the default range rather than to an empty field.
 */
export function fitOf(
  fit: PresentationTemplateFit | null | undefined
): PresentationTemplateFit | null {
  if (!fit) return null
  return {
    mode: fit.mode,
    vertical_align: fit.vertical_align,
    roles: Object.fromEntries(
      PRESENTATION_TEMPLATE_FIT_ROLES.map((role) => [
        role,
        { ...FIT_DEFAULTS.roles[role], ...fit.roles[role] },
      ])
    ) as PresentationTemplateFit['roles'],
  }
}

/** The editable part of a template: everything a PATCH may carry, in the record's own shape. */
export type TemplateDraft = Omit<PresentationTemplateRecord, 'kind'>

export function draftOf(template: PresentationTemplateRecord): TemplateDraft {
  return {
    name: template.name,
    description: template.description,
    keywords: [...(template.keywords ?? [])],
    colours: { ...template.colours },
    heading_font: template.heading_font,
    body_font: template.body_font,
    logo_asset_id: template.logo_asset_id,
    footer_text: template.footer_text,
    slide_size: template.slide_size,
    layout_hints: Object.fromEntries(
      PRESENTATION_TEMPLATE_LAYOUTS.map((layout) => [
        layout,
        {
          use: template.layout_hints?.[layout]?.use ?? 'allow',
          hint: template.layout_hints?.[layout]?.hint ?? '',
        },
      ])
    ) as TemplateDraft['layout_hints'],
    outline_instruction: template.outline_instruction,
    fit: fitOf(template.fit),
    // Absent for kind 'data'; the block of an uploaded master, edited as one piece.
    master: template.master ?? undefined,
    native: template.native ?? undefined,
  }
}

/** Keep phrases intact; commas and line breaks separate entries in the editable field. */
function templateKeywords(values: string[] | undefined): string[] {
  const phrases = (values ?? [])
    .flatMap((value) => value.split(/[,\r\n]/))
    .map((value) => value.trim())
    .filter(Boolean)
  return [...new Set(phrases)]
}

/** What goes to the backend: trimmed texts, an empty footer as "no footer". */
export function patchOf(draft: TemplateDraft): PresentationTemplatePatch {
  const footer = (draft.footer_text ?? '').trim()
  return {
    ...draft,
    name: draft.name.trim(),
    keywords: templateKeywords(draft.keywords),
    heading_font: draft.heading_font.trim(),
    body_font: draft.body_font.trim(),
    footer_text: footer.length > 0 ? footer : null,
    outline_instruction: draft.outline_instruction.trim(),
    // The whole block, or `null` when the template has none: an absent key would leave a stored
    // block untouched, so "Fest" has to be said explicitly.
    fit: draft.fit ?? null,
  }
}

export type TemplateProblem =
  | 'name'
  | 'description'
  | 'colours'
  | 'headingFont'
  | 'bodyFont'
  | 'footer'
  | 'hints'
  | 'outline'
  | 'fit'
  | 'master'
  | 'native'

/** The backend's rules, checked before sending so the person reads them in their own language. */
export function templateProblems(
  draft: TemplateDraft,
  kind: PresentationTemplateRecord['kind'] = 'data'
): TemplateProblem[] {
  const limits = PRESENTATION_TEMPLATE_LIMITS
  const problems: TemplateProblem[] = []
  const name = draft.name.trim()
  if (name.length < 1 || name.length > limits.nameMaxChars) problems.push('name')
  if (draft.description.length > limits.descriptionMaxChars) problems.push('description')
  if (Object.values(draft.colours).some((value) => !HEX.test(value))) problems.push('colours')
  if (!FONT.test(draft.heading_font.trim())) problems.push('headingFont')
  if (!FONT.test(draft.body_font.trim())) problems.push('bodyFont')
  const footer = (draft.footer_text ?? '').trim()
  if (footer.length > limits.footerMaxChars || /[\r\n]/.test(footer)) problems.push('footer')
  if (
    PRESENTATION_TEMPLATE_LAYOUTS.some(
      (layout) => draft.layout_hints[layout].hint.length > limits.layoutHintMaxChars
    )
  ) {
    problems.push('hints')
  }
  const outline = draft.outline_instruction.trim()
  if (outline.length < 1 || outline.length > limits.outlineInstructionMaxChars) {
    problems.push('outline')
  }
  if (draft.fit && fitProblems(draft.fit).size > 0) problems.push('fit')
  // An uploaded master without a page serving `bullets`, or with an unusable zone, is refused here
  // exactly as Core refuses it — there is no silent fallback to a data template.
  if (kind === 'master' && !draft.native && masterProblems(draft.master).length > 0) problems.push('master')
  if (draft.native && (!draft.native.catalogue.layouts.some((layout) => layout.enabled && layout.kind !== 'cover') ||
    draft.native.catalogue.layouts.some((layout) => layout.purpose.length > 2_000))) problems.push('native')
  return problems
}

/**
 * The numbers of "Textanpassung" that must not be sent, as `role.field` keys: empty, outside the
 * range the input offers, or a minimum above its maximum. Both fields of a reversed pair are
 * named, so the person sees which two do not go together.
 */
export function fitProblems(fit: PresentationTemplateFit | null): Set<string> {
  const bad = new Set<string>()
  if (!fit) return bad
  for (const role of PRESENTATION_TEMPLATE_FIT_ROLES) {
    const range = fit.roles[role]
    for (const { field, unit } of FIT_FIELDS) {
      const value = range[field]
      const bounds = FIT_BOUNDS[unit]
      if (!Number.isFinite(value) || value < bounds.min || value > bounds.max) {
        bad.add(`${role}.${field}`)
      }
    }
    if (range.min_font_pt > range.max_font_pt) {
      bad.add(`${role}.min_font_pt`)
      bad.add(`${role}.max_font_pt`)
    }
    if (range.min_line_spacing > range.max_line_spacing) {
      bad.add(`${role}.min_line_spacing`)
      bad.add(`${role}.max_line_spacing`)
    }
  }
  return bad
}

/** Date and time of a stored moment in the reader's locale; `null` for no or an unreadable value. */
function dateTimeText(locale: string, value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true })
}

function dateText(locale: string, value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)
}

/** The stored logo, shown small. Read through the ordinary authorized file download. */
function LogoThumbnail({ assetId, alt }: { assetId: string; alt: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    let created: string | null = null
    setUrl(null)
    assetsAPI
      .fetchAssetFile(assetId)
      .then((file) => {
        if (!active) return
        if (!(PRESENTATION_TEMPLATE_LIMITS.logoMimes as readonly string[]).includes(file.mime)) {
          return
        }
        created = URL.createObjectURL(file.blob)
        setUrl(created)
      })
      .catch(() => undefined)
    return () => {
      active = false
      if (created) URL.revokeObjectURL(created)
    }
  }, [assetId])
  // eslint-disable-next-line @next/next/no-img-element -- a blob URL of an authorized download
  return url ? <img className={local.logoThumb} src={url} alt={alt} /> : null
}

function labelOr(t: Translate, key: string, fallback: string): string {
  return t.has(key) ? t(key) : fallback
}

function errorReason(error: unknown): string | null {
  return error instanceof PresentationTemplateApiError && error.status < 500 ? error.message : null
}

interface SectionProps {
  /** Live and trashed templates; `null` until read. */
  templates: PresentationTemplate[] | null
  state: 'loading' | 'ready' | 'forbidden' | 'error'
  canEdit: boolean
  defaultTemplateKey: string
  onReload: () => Promise<void> | void
}

/**
 * "Vorlagen" inside the process card: the list, or — replacing the list, never beside it — the
 * editor of one template.
 */
export function PresentationTemplatesSection({
  templates,
  state,
  canEdit,
  defaultTemplateKey,
  onReload,
}: SectionProps) {
  const t = useTranslations('settings.processesPage')
  const locale = useLocale()
  const [editingKey, setEditingKey] = useState<string | null>(null)
  /** "Vorlage hochladen": the master editor, before any record exists. */
  const [uploading, setUploading] = useState<'master' | 'native' | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [trashOpen, setTrashOpen] = useState(false)
  const undoRef = useRef<{ key: string; dismiss: () => void; timer: number } | null>(null)

  // `/automations?process=audio.presentation&template=<key>` opens that template's editor.
  useEffect(() => {
    const key = new URLSearchParams(window.location.search).get('template')
    if (key) setEditingKey(key)
  }, [])

  const clearUndo = useCallback(() => {
    const current = undoRef.current
    if (!current) return
    window.clearTimeout(current.timer)
    current.dismiss()
    undoRef.current = null
  }, [])

  const restore = useCallback(
    async (key: string, viaUndo: boolean) => {
      if (viaUndo) {
        if (undoRef.current?.key !== key) return
        clearUndo()
      }
      setBusyKey(key)
      setFailure(null)
      try {
        await presentationTemplatesApi.restore(key)
        toast.success({ title: t('audioPresentation.templates.restored'), duration: 3000 })
      } catch (error) {
        setFailure(
          errorReason(error)
            ? t('audioPresentation.failedWith', { reason: errorReason(error) ?? '' })
            : t('audioPresentation.templates.restoreFailed')
        )
        setTrashOpen(true)
      } finally {
        setBusyKey(null)
        await onReload()
      }
    },
    [clearUndo, onReload, t]
  )

  // Ctrl/Cmd+Z right after a delete restores it, unless the caret is in a text field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const pending = undoRef.current
      if (!pending || event.key.toLowerCase() !== 'z' || !(event.ctrlKey || event.metaKey)) return
      if (event.shiftKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      event.preventDefault()
      void restore(pending.key, true)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [restore])

  useEffect(() => clearUndo, [clearUndo])

  const remove = async (template: PresentationTemplate) => {
    clearUndo()
    setBusyKey(template.key)
    setFailure(null)
    try {
      await presentationTemplatesApi.remove(template.key)
      const handle = toast.success({
        title: t('audioPresentation.templates.movedToTrash', { name: template.name }),
        description: t('audioPresentation.templates.undoHint'),
        duration: UNDO_WINDOW_MS,
        action: (
          <ToastAction
            altText={t('audioPresentation.templates.undo')}
            data-template-undo="true"
            onClick={(event) => {
              event.preventDefault()
              void restore(template.key, true)
            }}
          >
            {t('audioPresentation.templates.undo')}
          </ToastAction>
        ),
      })
      undoRef.current = {
        key: template.key,
        dismiss: handle.dismiss,
        timer: window.setTimeout(() => {
          if (undoRef.current?.key === template.key) undoRef.current = null
        }, UNDO_WINDOW_MS),
      }
    } catch (error) {
      setFailure(
        errorReason(error)
          ? t('audioPresentation.failedWith', { reason: errorReason(error) ?? '' })
          : t('audioPresentation.templates.deleteFailed')
      )
    } finally {
      setBusyKey(null)
      await onReload()
    }
  }

  const duplicate = async (template: PresentationTemplate) => {
    setBusyKey(template.key)
    setFailure(null)
    try {
      const copy = await presentationTemplatesApi.duplicate(
        template.key,
        t('audioPresentation.templates.copyName', { name: template.name }).slice(
          0,
          PRESENTATION_TEMPLATE_LIMITS.nameMaxChars
        )
      )
      await onReload()
      setEditingKey(copy.key)
    } catch (error) {
      setFailure(
        errorReason(error)
          ? t('audioPresentation.failedWith', { reason: errorReason(error) ?? '' })
          : t('audioPresentation.templates.duplicateFailed')
      )
    } finally {
      setBusyKey(null)
    }
  }

  /**
   * A new template starts from the built-in "Business" values and opens in the editor. This is the
   * path of a `data` template only: an uploaded one needs its pages read from a file first, so it
   * starts in `MasterTemplateCreator` instead.
   */
  const createNew = async () => {
    setBusyKey('__new__')
    setFailure(null)
    try {
      // Version 1 of `business` is always the built-in: a workspace's own versions start at 2.
      const base = await presentationTemplatesApi.get('business', 1)
      const baseDraft = draftOf(base)
      const created = await presentationTemplatesApi.create({
        ...baseDraft,
        kind: 'data',
        name: t('audioPresentation.templates.newName'),
        description: '',
        keywords: [],
        logo_asset_id: null,
        footer_text: null,
        // A record carries the block or no key at all: `fit: null` is a PATCH verb ("clear it"),
        // which the record schema does not take.
        fit: baseDraft.fit ?? undefined,
      })
      await onReload()
      setEditingKey(created.key)
    } catch (error) {
      setFailure(
        errorReason(error)
          ? t('audioPresentation.failedWith', { reason: errorReason(error) ?? '' })
          : t('audioPresentation.templates.createFailed')
      )
    } finally {
      setBusyKey(null)
    }
  }

  if (uploading) {
    return (
      <MasterTemplateCreator
        mode={uploading}
        canEdit={canEdit}
        t={t}
        onClose={() => setUploading(null)}
        onCreated={async (key) => {
          setUploading(null)
          await onReload()
          setEditingKey(key)
        }}
      />
    )
  }

  if (editingKey) {
    return (
      <TemplateEditor
        key={editingKey}
        templateKey={editingKey}
        canEdit={canEdit}
        t={t}
        onClose={() => setEditingKey(null)}
        onSaved={onReload}
      />
    )
  }

  const live = (templates ?? []).filter((template) => template.deleted_at === null)
  const trashed = (templates ?? []).filter((template) => template.deleted_at !== null)

  return (
    <div
      className={cn(styles.field, styles.fieldWide)}
      data-audio-presentation="templates"
      id="presentation-templates"
    >
      <span className={styles.fieldLabel}>{t('audioPresentation.templates.title')}</span>
      <div className={styles.editorCell}>
        {state !== 'ready' ? (
          <StateLine
            loading={state === 'loading'}
            text={t(`audioPresentation.templates.state.${state}`)}
          />
        ) : (
          <>
            <ul className={local.templateList}>
              {live.map((template) => (
                <li
                  key={template.key}
                  className={local.templateRow}
                  data-template-row={template.key}
                >
                  <span className={local.templateName}>{template.name}</span>
                  {template.origin === 'builtin' ? (
                    <Badge size="xs" icon={false}>{t('audioPresentation.templates.builtin')}</Badge>
                  ) : template.is_builtin_key ? (
                    <Badge size="xs" icon={false}>
                      {t('audioPresentation.templates.builtinEdited')}
                    </Badge>
                  ) : null}
                  {template.key === defaultTemplateKey ? (
                    <Badge size="xs" icon={false}>
                      {t('audioPresentation.templates.isDefault')}
                    </Badge>
                  ) : null}
                  <span className={local.templateMeta}>
                    {t('audioPresentation.templates.version', { version: template.version })}
                  </span>
                  <span className={local.templateActions}>
                    <Button
                      size="xs"
                      variant="neutral"
                      disabled={busyKey !== null}
                      onClick={() => setEditingKey(template.key)}
                    >
                      {canEdit ? t('editor.edit') : t('audioPresentation.templates.view')}
                    </Button>
                    {canEdit ? (
                      <Button
                        size="xs"
                        variant="neutral"
                        disabled={busyKey !== null}
                        onClick={() => void duplicate(template)}
                      >
                        {t('audioPresentation.templates.duplicate')}
                      </Button>
                    ) : null}
                    {canEdit && template.origin === 'tenant' ? (
                      <Button
                        size="xs"
                        variant="neutral"
                        disabled={busyKey !== null}
                        onClick={() => void remove(template)}
                        >
                        {t('audioPresentation.templates.delete')}
                      </Button>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
            <div className={styles.editorActions}>
              {canEdit ? (
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={busyKey !== null}
                  onClick={() => void createNew()}
                >
                  {t('audioPresentation.templates.new')}
                </Button>
              ) : null}
              {canEdit ? (
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={busyKey !== null}
                  data-template-upload=""
                  onClick={() => setUploading('master')}
                >
                  {t('audioPresentation.templates.newMaster')}
                </Button>
              ) : null}
              {canEdit ? (
                <Button size="xs" variant="neutral"
                  disabled={busyKey !== null} data-native-template-upload=""
                  onClick={() => setUploading('native')}>
                  {t('audioPresentation.templates.native.upload')}
                </Button>
              ) : null}
              {trashed.length > 0 ? (
                <Button
                  size="xs"
                  variant="neutral"
                  aria-expanded={trashOpen}
                  onClick={() => setTrashOpen((value) => !value)}
                >
                  {t('audioPresentation.templates.trash', { count: trashed.length })}
                </Button>
              ) : null}
              {failure ? (
                <span className={cn(styles.editorNotice, styles.error)} role="alert">
                  {failure}
                </span>
              ) : null}
            </div>
            <span className={cn(local.hint, local.hintBlock)}>
              {t('audioPresentation.templates.listHint')}
            </span>
            {trashOpen && trashed.length > 0 ? (
              <ul className={local.templateList} data-template-trash="">
                {trashed.map((template) => (
                  <li key={`${template.key}@${template.version}`} className={local.templateRow}>
                    <span className={local.templateName}>{template.name}</span>
                    <span className={local.templateMeta}>
                      {t('audioPresentation.templates.version', { version: template.version })}
                    </span>
                    {/* Two trashed templates can carry the same name: when each was deleted and
                        when it goes for good tells them apart. Unknown reads "?", never a guess. */}
                    <span className={local.templateMeta}>
                      {t('audioPresentation.templates.trashedAt', {
                        deleted: dateTimeText(locale, template.deleted_at) ?? '?',
                        purge: dateText(locale, template.purge_at) ?? '?',
                      })}
                    </span>
                    {canEdit ? (
                      <span className={local.templateActions}>
                        <Button
                          size="xs"
                          variant="neutral"
                          disabled={busyKey !== null}
                          onClick={() => void restore(template.key, false)}
                        >
                          {t('audioPresentation.templates.restore')}
                        </Button>
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}

/** Placeholder rows while something is read; the sentence when it could not be read. */
function StateLine({ loading, text }: { loading: boolean; text: string }) {
  return loading ? (
    <div role="status" aria-busy="true" aria-label={text} className={local.loading}>
      <Skeleton />
      <Skeleton />
    </div>
  ) : (
    <span className={cn(styles.fieldValue, styles.error)} role="alert">
      {text}
    </span>
  )
}

function Row({
  label,
  htmlFor,
  setting,
  children,
}: {
  label: string
  htmlFor?: string
  setting: string
  children: ReactNode
}) {
  return (
    <div
      className={cn(styles.field, styles.fieldWide, setting === 'master' && local.masterRow)}
      data-template-field={setting}
    >
      {htmlFor ? (
        <label htmlFor={htmlFor} className={cn(styles.fieldLabel, local.labelWrap)}>
          {label}
        </label>
      ) : (
        <span className={cn(styles.fieldLabel, local.labelWrap)}>{label}</span>
      )}
      <div className={styles.editorCell}>{children}</div>
    </div>
  )
}

/**
 * "Vorlage hochladen": the entry point into the master editor, and the only way a `master` record
 * comes into being from the UI. Core reads a master's pages out of the uploaded PDF, so the record
 * cannot be created empty and filled in afterwards — the intake comes first, and the save carries
 * the `master` block it produced. Every other field starts from the built-in "Business" template,
 * exactly as a new data template does, and is editable in the ordinary editor that opens after the
 * save. The master block itself has one owner: `PresentationMasterEditor`, unchanged.
 */
function MasterTemplateCreator({
  mode,
  canEdit,
  t,
  onClose,
  onCreated,
}: {
  mode: 'master' | 'native'
  canEdit: boolean
  t: Translate
  onClose: () => void
  onCreated: (key: string) => Promise<void> | void
}) {
  const baseId = useId()
  const locale = useLocale()
  const limits = PRESENTATION_TEMPLATE_LIMITS
  const nameId = `${baseId}-name`
  const [draft, setDraft] = useState<TemplateDraft | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'quiet' | 'error'; text: string } | null>(null)

  // The fields this panel does not show still have to make a valid record: they come from the
  // built-in template, whose version 1 is always the built-in one.
  useEffect(() => {
    let active = true
    presentationTemplatesApi
      .get('business', 1)
      .then((base) => {
        if (!active) return
        setDraft({
          ...draftOf(base),
          name: t(mode === 'native' ? 'audioPresentation.templates.native.newName' : 'audioPresentation.templates.newMasterName'),
          description: '',
          keywords: [],
          logo_asset_id: null,
          footer_text: null,
        })
        setLoadState('ready')
      })
      .catch(() => {
        if (active) setLoadState('error')
      })
    return () => {
      active = false
    }
  }, [t, mode])

  const header = (
    <div className={cn(styles.field, styles.fieldWide)} data-template-editor="upload">
      <span className={styles.fieldLabel}>{t('audioPresentation.templates.one')}</span>
      <div className={styles.editorCell}>
        <div className={local.inline}>
          <span>{t(mode === 'native' ? 'audioPresentation.templates.native.upload' : 'audioPresentation.templates.newMasterTitle')}</span>
          <Button
            size="xs"
            variant="neutral"
            onClick={onClose}
          >
            {t('audioPresentation.templates.backToList')}
          </Button>
        </div>
      </div>
    </div>
  )

  if (loadState !== 'ready' || !draft) {
    return (
      <>
        {header}
        <div className={cn(styles.field, styles.fieldWide)}>
          <span className={styles.fieldLabel} />
          <StateLine
            loading={loadState === 'loading'}
            text={t(
              loadState === 'loading'
                ? 'audioPresentation.templates.editorState.loading'
                : 'audioPresentation.templates.editorState.error'
            )}
          />
        </div>
      </>
    )
  }

  const master = draft.master ?? null
  const problems: TemplateProblem[] = mode === 'native' && !draft.native ? ['native' as const] : templateProblems(draft, 'master')
  const has = (problem: TemplateProblem) => problems.includes(problem)
  const set = (change: Partial<TemplateDraft>) => {
    setDraft({ ...draft, ...change })
    setNotice(null)
  }

  const save = async () => {
    // Without a read file there is no block, and a master without one renders nothing: the save
    // stays closed until the intake produced pages and `templateProblems` accepts them.
    if (mode === 'native' ? !draft.native : !master) return
    setSaving(true)
    setNotice(null)
    let createdKey: string | null = null
    try {
      const created = await presentationTemplatesApi.create({
        ...draft,
        name: draft.name.trim(),
        keywords: templateKeywords(draft.keywords),
        kind: 'master',
        // A record carries the block or no key at all: `fit: null` is a PATCH verb ("clear it"),
        // which the record schema does not take.
        fit: draft.fit ?? undefined,
        master: mode === 'native' ? undefined : master,
        native: mode === 'native' ? draft.native : undefined,
      })
      createdKey = created.key
      toast.success({
        title: t('audioPresentation.templates.savedVersion', { version: created.version }),
        duration: 3000,
      })
    } catch (error) {
      if (
        error instanceof PresentationTemplateApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        setNotice({ tone: 'quiet', text: t('editor.adminOnly') })
      } else {
        // Core's own refusal, in its own words — including the one that says a master is not
        // available yet. Nothing here pretends the record was stored.
        const reason = errorReason(error)
        setNotice({
          tone: 'error',
          text: reason
            ? t('audioPresentation.failedWith', { reason })
            : t('audioPresentation.templates.createFailed'),
        })
      }
    } finally {
      setSaving(false)
    }
    // Only once the record exists, and outside the try: a list reload that fails must not read as a
    // failed save — the template is stored either way.
    if (createdKey) await onCreated(createdKey)
  }

  return (
    <>
      {header}

      <Row label={t('audioPresentation.templates.fields.name')} htmlFor={nameId} setting="name">
        <span className={local.choice}>
          <Input
            id={nameId}
            size="xs"
            value={draft.name}
            maxLength={limits.nameMaxChars}
            disabled={saving}
            invalid={has('name')}
            onChange={(event) => set({ name: event.target.value })}
          />
        </span>
      </Row>

      <TemplateKeywordsField
        keywords={draft.keywords}
        disabled={saving || !canEdit}
        t={t}
        onChange={(keywords) => set({ keywords })}
      />

      {mode === 'native' ? (
        <Row label={t('audioPresentation.templates.native.layouts')} setting="native">
          <PresentationNativeEditor native={draft.native ?? null} canEdit={canEdit} disabled={saving}
            t={t} locale={locale} onChange={(native) => set({ native, master: undefined })} onNotice={setNotice} />
        </Row>
      ) : (
      <Row label={t('audioPresentation.templates.fields.master')} setting="master">
        <PresentationMasterEditor
          master={master}
          kind="master"
          canEdit={canEdit}
          disabled={saving}
          t={t}
          locale={locale}
          onChange={(next) => set({ master: next ?? undefined })}
          onNotice={setNotice}
        />
        {has('master') ? (
          <span className={cn(local.hint, local.hintBlock, styles.error)} role="alert">
            {masterProblems(draft.master)
              .map((problem) => t(`audioPresentation.templates.master.problemEditor.${problem}`))
              .join(' ')}
          </span>
        ) : null}
      </Row>

      )}

      <div className={cn(styles.field, styles.fieldWide)} data-template-field="actions">
        <span className={styles.fieldLabel} />
        <div className={styles.editorCell}>
          <div className={styles.editorActions}>
            {canEdit ? (
              <Button
                size="xs"
                loading={saving}
                disabled={saving || (mode === 'native' ? !draft.native : !master) || problems.length > 0}
                data-template-master-save=""
                onClick={() => void save()}
              >
                {t('controls.save')}
              </Button>
            ) : null}
            {notice ? (
              <span
                className={cn(styles.editorNotice, notice.tone === 'error' && styles.error)}
                role={notice.tone === 'error' ? 'alert' : 'status'}
              >
                {notice.text}
              </span>
            ) : null}
            {problems.length > 0 ? (
              <span className={cn(styles.editorNotice, styles.error)} role="alert">
                {problems
                  .map((problem) => t(`audioPresentation.templates.problem.${problem}`))
                  .join(' ')}
              </span>
            ) : null}
          </div>
          <span className={cn(local.hint, local.hintBlock)}>
            {!canEdit ? t('editor.adminOnly') : t(mode === 'native' ? 'audioPresentation.templates.native.createHint' : 'audioPresentation.templates.newMasterHint')}
          </span>
        </div>
      </div>
    </>
  )
}

function TemplateEditor({
  templateKey,
  canEdit,
  t,
  onClose,
  onSaved,
}: {
  templateKey: string
  canEdit: boolean
  t: Translate
  onClose: () => void
  onSaved: () => Promise<void> | void
}) {
  const baseId = useId()
  const locale = useLocale()
  const number = (value: number) => new Intl.NumberFormat(locale).format(value)
  const limits = PRESENTATION_TEMPLATE_LIMITS
  const [fonts, setFonts] = useState<RenderHostFonts | null>(null)
  /** An older version shown read-only; `null` = the current version, editable. */
  const [older, setOlder] = useState<PresentationTemplateDetail | null>(null)
  const [olderBusy, setOlderBusy] = useState(false)
  /** A save that met a newer version: the edit is kept until the person decides. */
  const [conflicted, setConflicted] = useState(false)
  const [detail, setDetail] = useState<PresentationTemplateDetail | null>(null)
  const [draft, setDraft] = useState<TemplateDraft | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'quiet' | 'error'; text: string } | null>(null)
  const [logoBusy, setLogoBusy] = useState(false)
  const [logoNotice, setLogoNotice] = useState<string | null>(null)
  const [logoName, setLogoName] = useState<string | null>(null)
  const [preview, setPreview] = useState<
    | { state: 'loading' }
    | { state: 'ready'; url: string }
    | { state: 'failed'; text: string }
    | null
  >(null)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const previewUrlRef = useRef<string | null>(null)

  const load = useCallback(async () => {
    try {
      const next = await presentationTemplatesApi.get(templateKey)
      setDetail(next)
      setDraft(draftOf(next))
      setLogoName(null)
      setLoadState('ready')
    } catch (error) {
      setLoadState(
        error instanceof PresentationTemplateApiError && error.status === 404 ? 'missing' : 'error'
      )
    }
  }, [templateKey])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    let active = true
    getRenderHostFonts()
      .then((result) => {
        if (active) setFonts(result)
      })
      .catch(() => {
        if (active) setFonts({ state: 'unknown', families: null, measured_at: null })
      })
    return () => {
      active = false
    }
  }, [])

  const dropPreview = useCallback(() => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current)
    previewUrlRef.current = null
    setPreview(null)
  }, [])

  useEffect(
    () => () => {
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current)
    },
    []
  )

  const showVersion = async (version: number) => {
    if (!detail) return
    dropPreview()
    setNotice(null)
    if (version === detail.version) {
      setOlder(null)
      setDraft(draftOf(detail))
      return
    }
    setOlderBusy(true)
    try {
      const next = await presentationTemplatesApi.get(templateKey, version)
      setOlder(next)
      setDraft(draftOf(next))
    } catch {
      setNotice({ tone: 'error', text: t('audioPresentation.templates.versionLoadFailed') })
    } finally {
      setOlderBusy(false)
    }
  }

  const header = (
    <div className={cn(styles.field, styles.fieldWide)} data-template-editor={templateKey}>
      <span className={styles.fieldLabel}>{t('audioPresentation.templates.one')}</span>
      <div className={styles.editorCell}>
        <div className={local.inline}>
          <span>{detail?.name ?? templateKey}</span>
          {detail && detail.versions.length > 1 ? (
            <span className={local.short}>
              <OptionSelect
                size="xs"
                aria-label={t('audioPresentation.templates.versionSelect')}
                value={String(older?.version ?? detail.version)}
                disabled={olderBusy || saving}
                onValueChange={(value) => void showVersion(Number(value))}
                options={[...detail.versions].reverse().map((entry) => ({
                  value: String(entry.version),
                  label:
                    entry.version === detail.version
                      ? t('audioPresentation.templates.versionCurrent', { version: entry.version })
                      : entry.origin === 'builtin'
                        ? t('audioPresentation.templates.versionBuiltin', { version: entry.version })
                        : t('audioPresentation.templates.version', { version: entry.version }),
                }))}
              />
            </span>
          ) : detail ? (
            <span className={local.templateMeta}>
              {t('audioPresentation.templates.version', { version: detail.version })}
            </span>
          ) : null}
          {(older ?? detail)?.origin === 'builtin' ? (
            <Badge size="xs" icon={false}>{t('audioPresentation.templates.builtin')}</Badge>
          ) : null}
          <Button
            size="xs"
            variant="neutral"
            onClick={onClose}
          >
            {t('audioPresentation.templates.backToList')}
          </Button>
        </div>
      </div>
    </div>
  )

  if (loadState !== 'ready' || !detail || !draft) {
    return (
      <>
        {header}
        <div className={cn(styles.field, styles.fieldWide)}>
          <span className={styles.fieldLabel} />
          <StateLine
            loading={loadState === 'loading' || loadState === 'ready'}
            text={t(
              `audioPresentation.templates.editorState.${loadState === 'ready' ? 'loading' : loadState}`
            )}
          />
        </div>
      </>
    )
  }

  // An older version is read, not edited: every field is locked while it is shown.
  const disabled = !canEdit || saving || older !== null
  const stored = draftOf(older ?? detail)
  const dirty = JSON.stringify(patchOf(draft)) !== JSON.stringify(patchOf(stored))
  const kind = (older ?? detail).kind
  const problems = templateProblems(draft, kind)
  const has = (problem: TemplateProblem) => problems.includes(problem)
  const set = (change: Partial<TemplateDraft>) => {
    setDraft({ ...draft, ...change })
    setNotice(null)
  }
  const measuredFonts = fonts?.state === 'measured' ? fonts.families : null
  const fontMissing = (family: string) =>
    measuredFonts !== null && !measuredFonts.includes(family.trim())
  const setHint = (
    layout: PresentationTemplateLayout,
    change: Partial<{ use: PresentationTemplateLayoutUse; hint: string }>
  ) =>
    set({
      layout_hints: {
        ...draft.layout_hints,
        [layout]: { ...draft.layout_hints[layout], ...change },
      },
    })

  /** "Textanpassung"; `null` until it is switched on, which is the fixed sizing of today. */
  const fit = draft.fit ?? null
  /** The fields that must not be sent; each one is marked and the save stays closed. */
  const fitBad = fitProblems(fit)
  const setFitMode = (mode: PresentationTemplateFitMode) =>
    // A template that never had a block stays without one while "Fest" is chosen: no setting at
    // all is exactly the fixed sizing of today. Switching on starts from FIT_DEFAULTS.
    set({ fit: !fit && mode === 'fixed' ? null : { ...(fit ?? FIT_DEFAULTS), mode } })
  const setFitAlign = (vertical_align: PresentationTemplateFitVerticalAlign) =>
    set({ fit: { ...(fit ?? FIT_DEFAULTS), vertical_align } })
  const setFitRole = (
    role: PresentationTemplateFitRole,
    field: keyof PresentationTemplateFitRoleRange,
    raw: string
  ) => {
    const base = fit ?? FIT_DEFAULTS
    // An emptied or unparseable field becomes NaN: it is marked, and `fitProblems` keeps it from
    // being sent. `0` would silently mean something else than "nothing entered".
    const value = raw.trim() === '' ? Number.NaN : Number(raw)
    set({
      fit: { ...base, roles: { ...base.roles, [role]: { ...base.roles[role], [field]: value } } },
    })
  }

  const save = async () => {
    setSaving(true)
    setNotice(null)
    try {
      const saved = await presentationTemplatesApi.update(
        templateKey,
        detail.version,
        patchOf(draft)
      )
      toast.success({
        title: t('audioPresentation.templates.savedVersion', { version: saved.version }),
        duration: 3000,
      })
      setConflicted(false)
      setOlder(null)
      await load()
      await onSaved()
    } catch (error) {
      if (isPresentationTemplateVersionConflict(error)) {
        // Someone saved a newer version. Read it (so the next save names the right version) but
        // keep what the person typed; they decide whether it becomes the next version.
        try {
          setDetail(await presentationTemplatesApi.get(templateKey))
        } catch {
          // The stale version stays; saving again answers the conflict again.
        }
        setConflicted(true)
      } else if (
        error instanceof PresentationTemplateApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        setNotice({ tone: 'quiet', text: t('editor.adminOnly') })
      } else {
        const reason = errorReason(error)
        setNotice({
          tone: 'error',
          text: reason ? t('audioPresentation.failedWith', { reason }) : t('controls.failed'),
        })
      }
    } finally {
      setSaving(false)
    }
  }

  const showPreview = async () => {
    dropPreview()
    setPreview({ state: 'loading' })
    try {
      const blob = await presentationTemplatesApi.preview(templateKey, {
        version: (older ?? detail).version,
        draft: patchOf(draft),
      })
      const url = URL.createObjectURL(blob)
      previewUrlRef.current = url
      setPreview({ state: 'ready', url })
    } catch (error) {
      const reason = errorReason(error)
      setPreview({
        state: 'failed',
        text: reason
          ? t('audioPresentation.templates.previewFailedWith', { reason })
          : t('audioPresentation.templates.previewFailed'),
      })
    }
  }

  const uploadLogo = async (file: File) => {
    setLogoNotice(null)
    if (!(limits.logoMimes as readonly string[]).includes(file.type)) {
      setLogoNotice(t('audioPresentation.templates.logoWrongType'))
      return
    }
    if (file.size > limits.logoMaxBytes) {
      setLogoNotice(
        t('audioPresentation.templates.logoTooLarge', {
          size: formatFileSize(locale, file.size) ?? '?',
          max: formatFileSize(locale, limits.logoMaxBytes) ?? '?',
        })
      )
      return
    }
    setLogoBusy(true)
    try {
      const asset = await assetsAPI.uploadDirect(file, { title: file.name, usage: 'dam' })
      setLogoName(file.name)
      set({ logo_asset_id: asset.id })
    } catch {
      setLogoNotice(t('audioPresentation.templates.logoUploadFailed'))
    } finally {
      setLogoBusy(false)
    }
  }

  const nameId = `${baseId}-name`
  const descriptionId = `${baseId}-description`
  const headingFontId = `${baseId}-heading-font`
  const bodyFontId = `${baseId}-body-font`
  const footerId = `${baseId}-footer`
  const sizeId = `${baseId}-size`
  const fitModeId = `${baseId}-fit-mode`
  const outlineId = `${baseId}-outline`
  const footerLength = (draft.footer_text ?? '').length

  return (
    <>
      {header}

      <Row label={t('audioPresentation.templates.fields.name')} htmlFor={nameId} setting="name">
        <span className={local.choice}>
          <Input
            id={nameId}
            size="xs"
            value={draft.name}
            maxLength={limits.nameMaxChars}
            disabled={disabled}
            invalid={has('name')}
            onChange={(event) => set({ name: event.target.value })}
          />
        </span>
      </Row>

      <TemplateKeywordsField
        keywords={draft.keywords}
        disabled={disabled}
        t={t}
        onChange={(keywords) => set({ keywords })}
      />

      <Row
        label={t('audioPresentation.templates.fields.description')}
        htmlFor={descriptionId}
        setting="description"
      >
        <Textarea
          id={descriptionId}
          autoGrow
              size="sm"
          rows={2}
          value={draft.description}
          maxLength={limits.descriptionMaxChars}
          disabled={disabled}
          onChange={(event) => set({ description: event.target.value })}
        />
      </Row>

      {!draft.native ? <>
      <Row label={t('audioPresentation.templates.fields.colours')} setting="colours">
        <div className={local.colours}>
          {Object.keys(draft.colours).map((key) => {
            const value = draft.colours[key]
            const id = `${baseId}-colour-${key}`
            const label = labelOr(t, `audioPresentation.templates.colour.${key}`, key)
            return (
              <span key={key} className={local.colour}>
                <span className={local.swatchCell}>
                  <Input
                    type="color"
                    size="xs"
                    aria-label={t('audioPresentation.templates.colourPicker', { name: label })}
                    value={HEX.test(value) ? value : '#000000'}
                    disabled={disabled}
                    onChange={(event) =>
                      set({ colours: { ...draft.colours, [key]: event.target.value.toUpperCase() } })
                    }
                  />
                </span>
                <span className={styles.numberCell}>
                  <Input
                    id={id}
                    size="xs"
                    value={value}
                    maxLength={7}
                    disabled={disabled}
                    invalid={!HEX.test(value)}
                    onChange={(event) =>
                      set({ colours: { ...draft.colours, [key]: event.target.value } })
                    }
                  />
                </span>
                <label htmlFor={id}>{label}</label>
              </span>
            )
          })}
        </div>
        {has('colours') ? (
          <span className={cn(local.hint, local.hintBlock, styles.error)} role="alert">
            {t('audioPresentation.templates.problem.colours')}
          </span>
        ) : null}
      </Row>

      {(
        [
          ['heading_font', 'headingFont', headingFontId],
          ['body_font', 'bodyFont', bodyFontId],
        ] as const
      ).map(([field, problem, id]) => {
        const value = draft[field]
        return (
          <Row
            key={field}
            label={t(`audioPresentation.templates.fields.${problem}`)}
            htmlFor={id}
            setting={field}
          >
            {measuredFonts ? (
              // Only fonts the server that draws the PDF really has. A stored font it does not
              // have stays selectable and is named as missing — it is not swapped silently.
              <span className={local.choice}>
                <OptionSelect
                  id={id}
                  size="xs"
                  value={value}
                  disabled={disabled}
                  onValueChange={(next) => set({ [field]: next })}
                  options={[
                    ...(fontMissing(value)
                      ? [
                          {
                            value,
                            label: t('audioPresentation.templates.fontNotOnServer', { name: value }),
                          },
                        ]
                      : []),
                    ...measuredFonts.map((family) => ({ value: family, label: family })),
                  ]}
                />
              </span>
            ) : (
              <span className={local.choice}>
                <Input
                  id={id}
                  size="xs"
                  value={value}
                  maxLength={limits.fontMaxChars}
                  disabled={disabled}
                  invalid={has(problem)}
                  onChange={(event) => set({ [field]: event.target.value })}
                />
              </span>
            )}
            {fontMissing(value) ? (
              <span className={cn(local.hint, local.hintBlock)} role="status">
                {t('audioPresentation.templates.fontMissingHint', { name: value })}
              </span>
            ) : null}
            {field === 'body_font' ? (
              <span className={cn(local.hint, local.hintBlock)}>
                {fonts === null
                  ? t('audioPresentation.templates.fontsLoading')
                  : measuredFonts
                    ? t('audioPresentation.templates.fontHintMeasured')
                    : t('audioPresentation.templates.fontHintUnknown')}
              </span>
            ) : null}
          </Row>
        )
      })}

      <Row label={t('audioPresentation.templates.fields.logo')} setting="logo">
        <div className={local.inline}>
          {draft.logo_asset_id ? (
            <LogoThumbnail
              assetId={draft.logo_asset_id}
              alt={t('audioPresentation.templates.logoAlt')}
            />
          ) : null}
          <span>
            {draft.logo_asset_id
              ? logoName
                ? t('audioPresentation.templates.logoNamed', { name: logoName })
                : t('audioPresentation.templates.logoSet')
              : t('audioPresentation.templates.logoNone')}
          </span>
          {canEdit ? (
            <>
              <input
                ref={fileRef}
                type="file"
                className={local.srOnlyFile}
                accept="image/png,image/jpeg"
                tabIndex={-1}
                aria-hidden="true"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void uploadLogo(file)
                }}
              />
              <Button
                size="xs"
                variant="neutral"
                loading={logoBusy}
                disabled={disabled || logoBusy}
                onClick={() => fileRef.current?.click()}
              >
                {draft.logo_asset_id
                  ? t('audioPresentation.templates.logoReplace')
                  : t('audioPresentation.templates.logoUpload')}
              </Button>
              {draft.logo_asset_id ? (
                <Button
                  size="xs"
                  variant="neutral"
                  disabled={disabled || logoBusy}
                  onClick={() => {
                    setLogoName(null)
                    set({ logo_asset_id: null })
                  }}
                >
                  {t('audioPresentation.templates.logoRemove')}
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
        <span
          className={cn(local.hint, local.hintBlock, logoNotice && styles.error)}
          role={logoNotice ? 'alert' : undefined}
        >
          {logoNotice ??
            t('audioPresentation.templates.logoHint', {
              max: formatFileSize(locale, limits.logoMaxBytes) ?? '?',
            })}
        </span>
      </Row>

      <Row
        label={t('audioPresentation.templates.fields.footer')}
        htmlFor={footerId}
        setting="footer_text"
      >
        <span className={local.choice}>
          <Input
            id={footerId}
            size="xs"
            value={draft.footer_text ?? ''}
            maxLength={limits.footerMaxChars}
            disabled={disabled}
            invalid={has('footer')}
            onChange={(event) => set({ footer_text: event.target.value })}
          />
        </span>
        <span className={cn(local.hint, local.hintBlock)}>
          {t('audioPresentation.templates.footerHint', {
            count: number(footerLength),
            max: number(limits.footerMaxChars),
          })}
        </span>
      </Row>

      <Row
        label={t('audioPresentation.templates.fields.format')}
        htmlFor={sizeId}
        setting="slide_size"
      >
        <span className={local.short}>
          <OptionSelect
            id={sizeId}
            size="xs"
            value={draft.slide_size}
            disabled={disabled}
            onValueChange={(value) => set({ slide_size: value as PresentationTemplateSlideSize })}
            options={PRESENTATION_TEMPLATE_SLIDE_SIZES.map((size) => ({ value: size, label: size }))}
          />
        </span>
      </Row>

      <Row label={t('audioPresentation.templates.fields.layoutHints')} setting="layout_hints">
        <div className={local.hints}>
          {PRESENTATION_TEMPLATE_LAYOUTS.map((layout) => {
            const name = labelOr(t, `audioPresentation.templates.layout.${layout}`, layout)
            const hint = draft.layout_hints[layout]
            return (
              <LayoutHintRow key={layout}>
                <span className={local.hintName}>{name}</span>
                <OptionSelect
                  size="sm"
                  aria-label={t('audioPresentation.templates.useLabel', { name })}
                  value={hint.use}
                  disabled={disabled}
                  onValueChange={(value) =>
                    setHint(layout, { use: value as PresentationTemplateLayoutUse })
                  }
                  options={PRESENTATION_TEMPLATE_LAYOUT_USES.map((use) => ({
                    value: use,
                    label: t(`audioPresentation.templates.use.${use}`),
                  }))}
                />
                <Textarea
                  size="sm"
                  autoGrow
                  rows={2}
                  aria-label={t('audioPresentation.templates.hintLabel', { name })}
                  value={hint.hint}
                  maxLength={limits.layoutHintMaxChars}
                  disabled={disabled}
                  onChange={(event) => setHint(layout, { hint: event.target.value })}
                />
              </LayoutHintRow>
            )
          })}
        </div>
        <span className={cn(local.hint, local.hintBlock)}>
          {t('audioPresentation.templates.layoutHintsHint', {
            max: number(limits.layoutHintMaxChars),
          })}
        </span>
      </Row>

      <Row label={t('audioPresentation.templates.fields.fit')} htmlFor={fitModeId} setting="fit">
        <div className={local.inline}>
          <span className={local.short}>
            <OptionSelect
              id={fitModeId}
              size="xs"
              value={fit?.mode ?? 'fixed'}
              disabled={disabled}
              onValueChange={(value) => setFitMode(value as PresentationTemplateFitMode)}
              options={PRESENTATION_TEMPLATE_FIT_MODES.map((mode) => ({
                value: mode,
                label: t(`audioPresentation.templates.fit.mode.${mode}`),
              }))}
            />
          </span>
          {fit ? (
            <span className={local.short}>
              <OptionSelect
                size="xs"
                aria-label={t('audioPresentation.templates.fit.alignLabel')}
                value={fit.vertical_align}
                disabled={disabled}
                onValueChange={(value) =>
                  setFitAlign(value as PresentationTemplateFitVerticalAlign)
                }
                options={PRESENTATION_TEMPLATE_FIT_ALIGNS.map((align) => ({
                  value: align,
                  label: t(`audioPresentation.templates.fit.align.${align}`),
                }))}
              />
            </span>
          ) : null}
        </div>
        {fit ? (
          <>
            {PRESENTATION_TEMPLATE_FIT_ROLES.map((role) => {
              const name = t(`audioPresentation.templates.fit.role.${role}`)
              return (
                <div key={role} role="group" aria-label={name}>
                  <span className={cn(local.hint, local.hintBlock)}>{name}</span>
                  <div className={local.colours}>
                    {FIT_FIELDS.map(({ field, unit }) => {
                      const id = `${baseId}-fit-${role}-${field}`
                      const value = fit.roles[role][field]
                      const bounds = FIT_BOUNDS[unit]
                      return (
                        <span key={field} className={local.colour}>
                          <span className={styles.numberCell}>
                            <Input
                              id={id}
                              type="number"
                              size="xs"
                              value={Number.isFinite(value) ? String(value) : ''}
                              min={bounds.min}
                              max={bounds.max}
                              step={bounds.step}
                              disabled={disabled}
                              invalid={fitBad.has(`${role}.${field}`)}
                              onChange={(event) => setFitRole(role, field, event.target.value)}
                            />
                          </span>
                          <label htmlFor={id}>
                            {t(`audioPresentation.templates.fit.field.${field}`)}
                          </label>
                        </span>
                      )
                    })}
                  </div>
                </div>
              )
            })}
            <span className={cn(local.hint, local.hintBlock)}>
              {t('audioPresentation.templates.fit.hint')}
            </span>
          </>
        ) : (
          <span className={cn(local.hint, local.hintBlock)}>
            {t('audioPresentation.templates.fit.fixedHint')}
          </span>
        )}
        {has('fit') ? (
          <span className={cn(local.hint, local.hintBlock, styles.error)} role="alert">
            {t('audioPresentation.templates.problem.fit')}
          </span>
        ) : null}
      </Row>

      </> : null}

      {kind === 'master' && !draft.native ? (
        <Row label={t('audioPresentation.templates.fields.master')} setting="master">
          <PresentationMasterEditor
            master={draft.master ?? null}
            kind={kind}
            canEdit={canEdit}
            disabled={disabled}
            t={t}
            locale={locale}
            onChange={(master) => set({ master: master ?? undefined })}
            onNotice={setNotice}
          />
          {has('master') ? (
            <span className={cn(local.hint, local.hintBlock, styles.error)} role="alert">
              {masterProblems(draft.master)
                .map((problem) => t(`audioPresentation.templates.master.problemEditor.${problem}`))
                .join(' ')}
            </span>
          ) : null}
          {/* The same sentence the default-template select disables an entry for, in one owner. */}
          <MasterProblemNotice kind={kind} master={draft.master} t={t} />
        </Row>
      ) : null}

      {draft.native ? (
        <Row label={t('audioPresentation.templates.native.layouts')} setting="native">
          <PresentationNativeEditor allowUpload={false} native={draft.native} canEdit={canEdit} disabled={disabled}
            t={t} locale={locale} onChange={(native) => set({ native })} onNotice={setNotice} />
        </Row>
      ) : null}

      <Row
        label={t('audioPresentation.templates.fields.outline')}
        htmlFor={outlineId}
        setting="outline_instruction"
      >
        <Textarea
          id={outlineId}
          autoGrow
          maxRows={16}
              size="sm"
          rows={6}
          value={draft.outline_instruction}
          disabled={disabled}
          invalid={has('outline')}
          onChange={(event) => set({ outline_instruction: event.target.value })}
        />
        <span className={cn(local.hint, local.hintBlock, has('outline') && styles.error)}>
          {t('audioPresentation.charCount', {
            count: number(draft.outline_instruction.length),
            max: number(limits.outlineInstructionMaxChars),
          })}
        </span>
      </Row>

      <div className={cn(styles.field, styles.fieldWide)} data-template-field="actions">
        <span className={styles.fieldLabel} />
        <div className={styles.editorCell}>
          <div className={styles.editorActions}>
            {canEdit && older ? (
              <Button
                size="xs"
                loading={saving}
                disabled={saving || problems.length > 0}
                onClick={() => void save()}
              >
                {t('audioPresentation.templates.restoreVersion')}
              </Button>
            ) : canEdit ? (
              <Button
                size="xs"
                loading={saving}
                disabled={saving || !dirty || problems.length > 0}
                onClick={() => void save()}
              >
                {conflicted ? t('audioPresentation.conflict.saveMine') : t('controls.save')}
              </Button>
            ) : null}
            {older ? (
              <Button
                size="xs"
                variant="neutral"
                disabled={saving}
                onClick={() => void showVersion(detail.version)}
              >
                {t('audioPresentation.templates.backToCurrent')}
              </Button>
            ) : null}
            {canEdit && dirty && !older ? (
              <Button
                size="xs"
                variant="neutral"
                disabled={saving}
                onClick={() => {
                  setDraft(stored)
                  setLogoName(null)
                  setNotice(null)
                  setConflicted(false)
                }}
              >
                {conflicted
                  ? t('audioPresentation.conflict.discard')
                  : t('audioPresentation.templates.discard')}
              </Button>
            ) : null}
            {!draft.native ? <Button
              size="xs"
              variant="neutral"
              loading={preview?.state === 'loading'}
              disabled={preview?.state === 'loading' || problems.length > 0}
              onClick={() => void showPreview()}
            >
              {t('audioPresentation.templates.preview')}
            </Button> : null}
            {preview && preview.state !== 'loading' ? (
              <Button
                size="xs"
                variant="neutral"
                onClick={dropPreview}
              >
                {t('audioPresentation.templates.previewClose')}
              </Button>
            ) : null}
            {notice ? (
              <span
                className={cn(styles.editorNotice, notice.tone === 'error' && styles.error)}
                role={notice.tone === 'error' ? 'alert' : 'status'}
              >
                {notice.text}
              </span>
            ) : null}
            {problems.length > 0 ? (
              <span className={cn(styles.editorNotice, styles.error)} role="alert">
                {problems
                  .map((problem) => t(`audioPresentation.templates.problem.${problem}`))
                  .join(' ')}
              </span>
            ) : null}
          </div>
          {conflicted ? (
            <span className={cn(local.hint, local.hintBlock)} role="alert">
              {t('audioPresentation.templates.conflict', { version: detail.version })}
            </span>
          ) : null}
          {older ? (
            <span className={cn(local.hint, local.hintBlock)} role="status">
              {t('audioPresentation.templates.olderHint', {
                version: older.version,
                current: detail.version,
              })}
            </span>
          ) : null}
          <span className={cn(local.hint, local.hintBlock)}>
            {!canEdit
              ? t('editor.adminOnly')
              : detail.origin === 'builtin'
                ? t('audioPresentation.templates.saveHintBuiltin')
                : t('audioPresentation.templates.saveHint')}
          </span>
          {preview?.state === 'failed' ? (
            <span className={cn(local.hint, local.hintBlock, styles.error)} role="alert">
              {preview.text}
            </span>
          ) : null}
          {preview?.state === 'ready' ? (
            <>
              <iframe
                className={local.previewFrame}
                src={preview.url}
                title={t('audioPresentation.templates.previewTitle', { name: draft.name })}
              />
              <span className={cn(local.hint, local.hintBlock)}>
                <a href={preview.url} target="_blank" rel="noreferrer">
                  {t('audioPresentation.templates.previewOpenTab')}
                </a>
                {dirty ? ` · ${t('audioPresentation.templates.previewUnsaved')}` : ''}
              </span>
              <span className={cn(local.hint, local.hintBlock)}>
                {fontMissing(draft.heading_font) || fontMissing(draft.body_font)
                  ? t('audioPresentation.templates.previewFontNote')
                  : t('audioPresentation.templates.previewPptxNote')}
              </span>
            </>
          ) : null}
        </div>
      </div>
    </>
  )
}

/** Shared by the upload form and every versioned template editor. */
function TemplateKeywordsField({
  keywords,
  disabled,
  t,
  onChange,
}: {
  keywords: string[] | undefined
  disabled: boolean
  t: Translate
  onChange: (keywords: string[]) => void
}) {
  const id = useId()
  return (
    <Row label={t('audioPresentation.templates.fields.keywords')} htmlFor={id} setting="keywords">
      <Textarea
        id={id}
        autoGrow
              size="sm"
        rows={2}
        value={(keywords ?? []).join('\n')}
        disabled={disabled}
        placeholder={t('audioPresentation.templates.keywordsExample')}
        aria-describedby={`${id}-hint`}
        onChange={(event) => onChange(event.target.value.split('\n'))}
      />
      <span id={`${id}-hint`} className={cn(local.hint, local.hintBlock)}>
        {t('audioPresentation.templates.keywordsHint')}
      </span>
    </Row>
  )
}

/** `display: contents`: the three cells sit directly in the hints grid. */
function LayoutHintRow({ children }: { children: ReactNode }) {
  return <span className={local.contents}>{children}</span>
}
