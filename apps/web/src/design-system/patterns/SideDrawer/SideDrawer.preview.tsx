'use client'

import * as React from 'react'

import { Button } from '../../primitives/Button'

import { SideDrawer, type SideDrawerMode } from './SideDrawer'
import styles from './SideDrawer.preview.module.css'

export interface SideDrawerPreviewCopy {
  pageTitle: string
  pageLine: string
  drawerLabel: string
  drawerTitle: string
  bodyLine: string
  handleLabel: string
  minimize: string
  restore: string
  close: string
  send: string
  minimizedSubtitle: string
  stopLabels: { standard: string; wide: string; full: string }
  states: { docked: string; overlay: string; wide: string; full: string; minimized: string; window: string }
}

/** Width of the room the fake page offers. The stage scrolls sideways on narrow screens. */
const STAGE_WIDTH = 1000

function Stage({
  copy,
  name,
  mode,
  initialStop,
  initiallyMinimized = false,
  available = STAGE_WIDTH,
  layer = 'content',
}: {
  copy: SideDrawerPreviewCopy
  name: string
  mode: SideDrawerMode
  initialStop: string
  initiallyMinimized?: boolean
  available?: number
  layer?: 'content' | 'window'
}) {
  const [stop, setStop] = React.useState(initialStop)
  const [minimized, setMinimized] = React.useState(initiallyMinimized)
  const [open, setOpen] = React.useState(true)
  const [push, setPush] = React.useState(0)
  return (
    <figure className={styles.figure}>
      <figcaption className={styles.caption}>{name}</figcaption>
      <div className={styles.scroller}>
        <div className={styles.stage} style={{ inlineSize: STAGE_WIDTH }}>
          <div className={styles.page} style={{ paddingInlineEnd: push }}>
            <h4 className={styles.pageTitle}>{copy.pageTitle}</h4>
            <p className={styles.pageLine}>{copy.pageLine}</p>
            <div className={styles.pageCards}>
              <span />
              <span />
              <span />
            </div>
            {!open ? (
              <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
                {copy.restore}
              </Button>
            ) : null}
          </div>
          <SideDrawer
            open={open}
            onOpenChange={setOpen}
            stop={stop}
            onStopChange={setStop}
            mode={mode}
            layer={layer}
            availableWidth={available}
            onWidthChange={setPush}
            rootVariable={false}
            top={0}
            phoneBreakpoint={0}
            label={copy.drawerLabel}
            title={copy.drawerTitle}
            actions={
              <>
                <Button variant="ghost" size="sm" onClick={() => setMinimized(true)}>
                  {copy.minimize}
                </Button>
                <Button variant="ghost" size="sm" iconOnly icon="action.close" aria-label={copy.close} onClick={() => setOpen(false)} />
              </>
            }
            footer={
              <div className={styles.footer}>
                <Button size="sm">{copy.send}</Button>
              </div>
            }
            handleLabel={copy.handleLabel}
            stopLabels={copy.stopLabels}
            onMinimize={() => setMinimized(true)}
            minimized={minimized}
            minimizedSubtitle={copy.minimizedSubtitle}
            onRestore={() => setMinimized(false)}
            restoreLabel={copy.restore}
            closeLabel={copy.close}
          >
            <p className={styles.bodyLine}>{copy.bodyLine}</p>
          </SideDrawer>
        </div>
      </div>
    </figure>
  )
}

/** Docked, overlay, wide, full and minimised, each over a fake page. */
export function SideDrawerPreview({ copy }: { copy: SideDrawerPreviewCopy }) {
  return (
    <div className={styles.list}>
      <Stage copy={copy} name={copy.states.docked} mode="docked" initialStop="standard" available={1200} />
      <Stage copy={copy} name={copy.states.overlay} mode="overlay" initialStop="standard" />
      <Stage copy={copy} name={copy.states.window} mode="auto" initialStop="standard" available={1400} layer="window" />
      <Stage copy={copy} name={copy.states.wide} mode="auto" initialStop="wide" available={1400} />
      <Stage copy={copy} name={copy.states.full} mode="auto" initialStop="full" />
      <Stage copy={copy} name={copy.states.minimized} mode="auto" initialStop="standard" initiallyMinimized />
    </div>
  )
}
