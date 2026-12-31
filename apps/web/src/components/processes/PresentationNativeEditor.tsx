'use client'

import { useId, useRef, useState } from 'react'
import type { useTranslations } from 'next-intl'
import { Button, Checkbox, Field, Label, Textarea, cn } from '@/design-system'
import { assetsAPI } from '@/lib/api/assets'
import { formatFileSize } from '@/lib/file-size'
import {
  PRESENTATION_NATIVE_LIMITS,
  presentationTemplatesApi,
  PresentationTemplateApiError,
  type PresentationNative,
} from '@/lib/api/presentation-templates'
import local from './audioPresentation.module.css'
import styles from './processes.module.css'

type Translate = ReturnType<typeof useTranslations>

export function PresentationNativeEditor({ native, canEdit, disabled, t, locale, onChange, onNotice, allowUpload = true }: {
  allowUpload?: boolean
  native: PresentationNative | null
  canEdit: boolean
  disabled: boolean
  t: Translate
  locale: string
  onChange: (native: PresentationNative) => void
  onNotice: (notice: { tone: 'quiet' | 'error'; text: string } | null) => void
}) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [filename, setFilename] = useState<string | null>(null)
  const limits = PRESENTATION_NATIVE_LIMITS
  const number = (value: number) => new Intl.NumberFormat(locale).format(value)
  const read = async (file: File | undefined) => {
    if (!file) return
    if (!/\.(potx|pptx)$/iu.test(file.name)) {
      onNotice({ tone: 'error', text: t('audioPresentation.templates.native.wrongType') })
      return
    }
    if (file.size > limits.maxBytes) {
      onNotice({ tone: 'error', text: t('audioPresentation.templates.master.tooLarge', {
        size: formatFileSize(locale, file.size) ?? '?', max: formatFileSize(locale, limits.maxBytes) ?? '?',
      }) })
      return
    }
    setBusy(true)
    onNotice(null)
    try {
      const asset = await assetsAPI.uploadDirect(file, { title: file.name, usage: 'dam' })
      const result = await presentationTemplatesApi.nativeIntake({ pptx_asset_id: asset.id })
      onChange(result.native)
      setFilename(file.name)
    } catch (error) {
      onNotice({ tone: 'error', text: error instanceof PresentationTemplateApiError && error.status < 500
        ? t('audioPresentation.failedWith', { reason: error.message })
        : t('audioPresentation.templates.native.readFailed') })
    } finally {
      setBusy(false)
      if (input.current) input.current.value = ''
    }
  }
  const locked = disabled || busy || !canEdit
  return (
    <div data-native-template-editor="">
      {canEdit && allowUpload ? <div className={local.inline}>
        <input ref={input} type="file" hidden accept={`.potx,.pptx,${limits.potxMime},${limits.pptxMime}`}
          disabled={locked} onChange={(event) => void read(event.target.files?.[0])} />
        <Button size="xs" variant="neutral" leadingIcon="action.upload" loading={busy}
          disabled={locked} onClick={() => input.current?.click()}>
          {t('audioPresentation.templates.native.choose')}
        </Button>
      </div> : null}
      {filename ? <span className={cn(local.hint, local.hintBlock)}>
        {t('audioPresentation.templates.master.pickedPptx', { name: filename })}
      </span> : null}
      <span className={cn(local.hint, local.hintBlock)}>
        {t('audioPresentation.templates.native.hint', { max: formatFileSize(locale, limits.maxBytes) ?? '?' })}
      </span>
      <span className={cn(local.hint, local.hintBlock)}>
        {t('audioPresentation.templates.native.outputs')}
      </span>
      {native ? <>
        <span className={cn(local.hint, local.hintBlock)}>
          {t('audioPresentation.templates.native.layoutCount', { count: native.catalogue.layouts.length })}
        </span>
        {native.catalogue.layouts.map((layout, index) => (
          <fieldset key={layout.id} disabled={locked} className={local.nativeLayout}>
            <legend>{layout.name}</legend>
            <span className={styles.editorCheck}>
              <Checkbox
                flush
                size="sm"
                id={`${id}-enabled-${index}`}
                checked={layout.enabled}
                disabled={locked}
                onCheckedChange={(checked) => onChange({ ...native, catalogue: { ...native.catalogue,
                  layouts: native.catalogue.layouts.map((item, i) => i === index ? { ...item, enabled: checked === true } : item),
                } })}
              />
              <Label htmlFor={`${id}-enabled-${index}`}>
                {t('audioPresentation.templates.native.enabled')}
              </Label>
            </span>
            <Field label={t('audioPresentation.templates.native.purpose')} controlId={`${id}-purpose-${index}`}>
              <Textarea size="sm" rows={3} value={layout.purpose}
                maxLength={limits.purposeMaxChars} disabled={locked}
                onChange={(event) => onChange({ ...native, catalogue: { ...native.catalogue,
                  layouts: native.catalogue.layouts.map((item, i) => i === index ? { ...item, purpose: event.target.value } : item),
                } })} />
            </Field>
            <span className={cn(local.hint, local.hintBlock)}>
              {t('audioPresentation.charCount', { count: number(layout.purpose.length), max: number(limits.purposeMaxChars) })}
            </span>
            <ul className={local.nativeFields}>
              {layout.fields.map((field) => <li key={field.field}>
                <strong>{field.placeholder_name || t('audioPresentation.templates.native.field')}</strong>
                {' · '}{t(`audioPresentation.templates.native.${field.numbered ? 'numbered' : field.bulleted ? 'bulleted' : 'text'}`)}
                {' · '}{t('audioPresentation.templates.native.capacity', {
                  chars: number(field.chars_per_line), lines: number(field.max_lines), font: number(field.font_pt),
                })}
              </li>)}
            </ul>
          </fieldset>
        ))}
        {!native.catalogue.layouts.some((layout) => layout.enabled && layout.kind !== 'cover') ?
          <span className={cn(local.hint, local.hintBlock, styles.error)} role="alert">
            {t('audioPresentation.templates.native.noEnabled')}
          </span> : null}
      </> : <span className={cn(local.hint, local.hintBlock)}>{t('audioPresentation.templates.native.noneYet')}</span>}
    </div>
  )
}
