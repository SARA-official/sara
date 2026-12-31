'use client'

import { useRef, useState } from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import {
  MobileBar,
  MobileBarTitleSwitcher,
  MobileNavigation,
  type MobileBarCopy,
  type MobileNavigationCopy,
} from './MobileNavigation'
import styles from './MobileNavigation.module.css'

export interface MobileNavigationPreviewProps {
  barCopy: MobileBarCopy
  navigationCopy: MobileNavigationCopy
  title: string
  notificationLabel: string
}

export function MobileNavigationPreview({
  barCopy,
  navigationCopy,
  title,
  notificationLabel,
}: MobileNavigationPreviewProps) {
  // The second bar shows a list page's title switcher.
  const switcherFrame = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <div className={styles.previewFrame}>
      <MobileBar
        title={title}
        copy={barCopy}
        actions={[
          <button key="notifications" type="button" aria-label={notificationLabel}>
            <SaraIcon name="navigation.notifications" size="md" decorative />
          </button>,
        ]}
      />
      <div ref={switcherFrame}>
        <MobileBar title={title} copy={barCopy} />
      </div>
      <MobileBarTitleSwitcher container={switcherFrame} label={title} count={112} expanded={open} onClick={() => setOpen((value) => !value)} />
      <MobileNavigation activeModule="home" copy={navigationCopy} />
    </div>
  )
}
