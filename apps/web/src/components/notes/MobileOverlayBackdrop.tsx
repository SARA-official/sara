import { useTranslations } from 'next-intl'

type MobileOverlayBackdropProps = {
  visible: boolean
  onClose: () => void
}

/** Closes the sheets for keyboard and screen reader; the surfaces above it bring their own scrim. */
export function MobileOverlayBackdrop({ visible, onClose }: MobileOverlayBackdropProps) {
  const t = useTranslations('navigation.notes.editor')
  if (!visible) return null

  return (
    <button
      type="button"
      className="nc-phone-backdrop"
      aria-label={t('closeOverlays')}
      onClick={onClose}
    />
  )
}
