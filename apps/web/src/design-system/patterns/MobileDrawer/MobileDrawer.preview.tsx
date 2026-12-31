'use client'

import * as React from 'react'

import { Button } from '../../primitives/Button'
import { Input } from '../../primitives/Input'
import { ActionRow, ActionRowList } from '../ActionRow'
import type { DrawerPoint } from '../DrawerHandle'
import { DrawerHeader, MobileDrawer, MobileDrawerCoordinator } from './MobileDrawer'
import styles from './MobileDrawer.module.css'

export interface MobileDrawerPreviewProps {
  resizeLabel: string
  pointLabels: Record<DrawerPoint, string>
  openLabel: string
  title: string
  description: string
  closeLabel: string
  inputLabel: string
  inputPlaceholder: string
  routeChangeLabel: string
  routeFocusLabel: string
  openSecondLabel: string
  secondTitle: string
  secondDescription: string
  secondCloseLabel: string
  secondItemLabel: string
}

export function MobileDrawerPreview({
  resizeLabel,
  pointLabels,
  openLabel,
  title,
  description,
  closeLabel,
  inputLabel,
  inputPlaceholder,
  routeChangeLabel,
  routeFocusLabel,
  openSecondLabel,
  secondTitle,
  secondDescription,
  secondCloseLabel,
  secondItemLabel,
}: MobileDrawerPreviewProps) {
  const [primaryOpen, setPrimaryOpen] = React.useState(false)
  const [secondaryOpen, setSecondaryOpen] = React.useState(false)
  const [menu, setMenu] = React.useState(false)
  const [routeKey, setRouteKey] = React.useState('preview-route-1')
  const routeFocusTargetRef = React.useRef<HTMLButtonElement>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)

  return (
    <div className={styles.previewActions}>
      <Button
        type="button"
        variant="secondary"
        size="md"
        data-navigation-action="open-mobile-drawer"
        onClick={() => setPrimaryOpen(true)}
      >
        {openLabel}
      </Button>
      <Button variant="secondary" onClick={() => setMenu(true)}>{secondItemLabel}</Button>
      <Button
        ref={routeFocusTargetRef}
        type="button"
        variant="secondary"
        size="md"
        data-navigation-action="route-focus-target"
      >
        {routeFocusLabel}
      </Button>
      <MobileDrawerCoordinator>
        <MobileDrawer open={menu} onOpenChange={setMenu} title={title} fit="content" edgeToEdge
          resizeLabel={closeLabel} pointLabels={pointLabels}
          header={<DrawerHeader title={<span>{title}</span>} closeLabel={closeLabel} onClose={() => setMenu(false)} />}>
          <div className={styles.previewMenu}>
            <ActionRowList divider="none" label={title}>
              <ActionRow density="compact" icon="action.edit" label={secondItemLabel} onClick={() => setMenu(false)} />
            </ActionRowList>
          </div>
        </MobileDrawer>
        <MobileDrawer
          resizeLabel={resizeLabel} pointLabels={pointLabels} expandOnKeyboard
          id="navigation-preview-primary"
          open={primaryOpen}
          onOpenChange={setPrimaryOpen}
          onEscapeKeyDown={(event) => {
            if (document.activeElement !== inputRef.current || !inputRef.current?.value) return
            event.preventDefault()
            inputRef.current.value = ''
          }}
          title={title}
          description={description}
          closeLabel={closeLabel}
          routeKey={routeKey}
          getRouteFocusTarget={() => routeFocusTargetRef.current}
        >
          <div className={styles.previewActions}>
            <label>
              {inputLabel}
              <Input
                ref={inputRef}
                type="text"
                data-navigation-action="drawer-input"
                placeholder={inputPlaceholder}
              />
            </label>
            <Button
              type="button"
              variant="secondary"
              size="md"
              data-navigation-action="route-change"
              onClick={() => setRouteKey((current) => `${current}-next`)}
            >
              {routeChangeLabel}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="md"
              data-navigation-action="open-second-drawer"
              onClick={() => setSecondaryOpen(true)}
            >
              {openSecondLabel}
            </Button>
          </div>
        </MobileDrawer>
        <MobileDrawer
          resizeLabel={resizeLabel} pointLabels={pointLabels} expandOnKeyboard
          id="navigation-preview-secondary"
          open={secondaryOpen}
          onOpenChange={setSecondaryOpen}
          title={secondTitle}
          description={secondDescription}
          closeLabel={secondCloseLabel}
        >
          <Button type="button" variant="secondary" size="md" onClick={() => setSecondaryOpen(false)}>
            {secondItemLabel}
          </Button>
        </MobileDrawer>
      </MobileDrawerCoordinator>
    </div>
  )
}
