import * as React from 'react'
import { useTranslations } from 'next-intl'
import styles from './AppFrame.module.css'

type NavigationResizerProps = {
  width: number
  dragging: boolean
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void
  onReset: () => void
}

export function NavigationResizer({
  width,
  dragging,
  onPointerDown,
  onReset,
}: NavigationResizerProps) {
  const t = useTranslations('navigation')
  const [hovered, setHovered] = React.useState(false)
  const active = hovered || dragging

  return (
    <div
      className={styles.navigationResizer}
      style={{ left: `${width - 6}px` }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      role="separator"
      aria-orientation="vertical"
      aria-valuemin={180}
      aria-valuemax={420}
      aria-valuenow={width}
      // The accessible name lives here, not on a `title` attribute: a `title` paints its own
      // browser-native tooltip on hover, which raced the `active`-driven badge below — both
      // showing "resize" copy at once, overlapping. The badge is the one on-hover hint now.
      aria-label={t('controls.resizeNavigation')}
      tabIndex={0}
    >
      <span className={`${styles.navigationGrab} ${active ? styles.navigationGrabActive : ''}`} />
      {active ? (
        <span className={styles.navigationResizeBadge}>
          {t('controls.resizeNavigationShort')}
          <br />
          {t('controls.resizeNavigationReset')}
        </span>
      ) : null}
    </div>
  )
}
