'use client'

import { createContext, useContext, type ReactNode } from 'react'

import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { PanelCard, type IconName } from '@/design-system'

import styles from './usage.module.css'

/** On the settings page a block is a settings group, in the administration a card with its own title. */
export const UsageFrameContext = createContext<'settings' | 'admin'>('admin')

export function UsageCard({
  id,
  title,
  icon,
  description,
  children,
}: {
  id?: string
  title: string
  icon?: IconName
  description?: ReactNode
  children: ReactNode
}) {
  const frame = useContext(UsageFrameContext)
  return (
    <div id={id} className={styles.block}>
      {frame === 'settings' ? (
        <SettingsGroup padded wrapDescription title={title} description={description}>
          {children}
        </SettingsGroup>
      ) : (
        <PanelCard size="lg" title={title} icon={icon} description={description}>
          {children}
        </PanelCard>
      )}
    </div>
  )
}
