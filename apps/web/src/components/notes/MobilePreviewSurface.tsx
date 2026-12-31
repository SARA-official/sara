'use client'

import { useTranslations } from 'next-intl'

import { Button } from '@/design-system'
import { NotePreviewArticle } from './NotesPreviewDialogs'

type MobilePreviewSurfaceProps = {
  markdown: string
  onClose: () => void
}

export function MobilePreviewSurface({ markdown, onClose }: MobilePreviewSurfaceProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <section className="nc-phone-preview">
      <div className="nc-phone-bar">
        <Button
          variant="ghost"
          iconOnly
          icon="navigation.chevronLeft"
          onClick={onClose}
          aria-label={t('closePreview')}
          title={t('closePreview')}
        />
        <p className="nc-bar-title">{t('previewTitle')}</p>
      </div>
      <div className="nc-phone-preview-text">
        <NotePreviewArticle markdown={markdown} emptyLabel={t('noContent')} />
      </div>
    </section>
  )
}
