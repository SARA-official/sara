import { Button, Dialog, DialogContent, DialogFooter, Field, Input } from '@/design-system'
import { useTranslations } from 'next-intl'

type NoteVisualLinkDialogProps = {
  open: boolean
  mode: 'insert' | 'edit'
  text: string
  url: string
  onOpenChange: (open: boolean) => void
  onTextChange: (value: string) => void
  onUrlChange: (value: string) => void
  onClose: () => void
  onApply: () => void
}

export function NoteVisualLinkDialog({
  open,
  mode,
  text,
  url,
  onOpenChange,
  onTextChange,
  onUrlChange,
  onClose,
  onApply,
}: NoteVisualLinkDialogProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={mode === 'edit' ? t('editLink') : t('insertLink')}
        description={t('linkDialogHint')}
        closeLabel={t('close')}
      >
        <div className="nc-stack">
          <Field label={t('linkTextLabel')}>
            <Input
              value={text}
              onChange={(event) => onTextChange(event.target.value)}
              placeholder={t('linkText')}
            />
          </Field>
          <Field label={t('url')}>
            <Input
              value={url}
              onChange={(event) => onUrlChange(event.target.value)}
              placeholder={t('urlPlaceholder')}
              autoCapitalize="off"
              autoCorrect="off"
            />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="neutral" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button onClick={onApply}>{t('apply')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
